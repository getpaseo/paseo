# frozen_string_literal: true

require "minitest/autorun"
require_relative "ios_review"

class IosReviewTest < Minitest::Test
  FakeApp = Struct.new(:id, :bundle_id, keyword_init: true)
  FakePreReleaseVersion = Struct.new(:version, :platform, keyword_init: true)
  FakeBuildBetaDetail = Struct.new(:external_build_state, :internal_build_state, keyword_init: true)
  FakeBetaAppReviewSubmission = Struct.new(:beta_review_state, keyword_init: true)
  FakeBuild = Struct.new(
    :id,
    :version,
    :processing_state,
    :uploaded_date,
    :expired,
    :pre_release_version,
    :build_beta_detail,
    :beta_app_review_submission,
    keyword_init: true,
  )
  FakeAppStoreVersion = Struct.new(:id, :version_string, :app_version_state, :app_store_state, :build, keyword_init: true)
  FakeReviewSubmission = Struct.new(:id, :state, :submitted_date, :app_store_version_for_review, keyword_init: true)

  class FakeUserError < StandardError; end

  class FakeUI
    attr_reader :messages, :importants, :successes

    def initialize
      @messages = []
      @importants = []
      @successes = []
    end

    def message(text)
      @messages << text
    end

    def important(text)
      @importants << text
    end

    def success(text)
      @successes << text
    end

    def user_error!(text)
      raise FakeUserError, text
    end
  end

  class FakeClock
    attr_reader :now

    def initialize(start = 1_000)
      @now = start
    end

    def call
      @now
    end

    def advance(seconds)
      @now += seconds
    end
  end

  # In-memory fake matching the SpaceshipClient surface.
  class FakeClient
    attr_accessor :live_version_record, :versions, :submissions, :builds
    attr_reader :canceled_submission_ids, :expired_build_numbers, :queried_version_state_filters, :queried_submission_state_filters

    def initialize(
      live_version_record: nil,
      versions: [],
      submissions: [],
      builds: [],
      submission_poll_states: nil,
      version_poll_states: nil,
      nightly_build_poll_states: nil
    )
      @live_version_record = live_version_record
      @versions = versions
      @submissions = submissions
      @builds = builds
      @submission_poll_states = submission_poll_states || {}
      @version_poll_states = version_poll_states || {}
      @nightly_build_poll_states = nightly_build_poll_states || {}
      @canceled_submission_ids = []
      @expired_build_numbers = []
      @queried_version_state_filters = []
      @queried_submission_state_filters = []
    end

    def live_version(_app)
      @live_version_record
    end

    def ios_versions(_app, states:)
      @queried_version_state_filters << states
      @versions.select do |v|
        state = IosReview.version_state(v)
        states.include?(state) || (state == "PROCESSING_FOR_APP_STORE" && states.include?("PROCESSING_FOR_DISTRIBUTION"))
      end
    end

    def get_app_store_version(app_store_version_id)
      version = @versions.find { |v| v.id == app_store_version_id }
      return nil if version.nil?

      queue = @version_poll_states[app_store_version_id]
      if queue && !queue.empty?
        next_state = queue.shift
        version.app_version_state = next_state
      end
      version
    end

    def review_submissions(_app, states:)
      @queried_submission_state_filters << states
      @submissions.select { |s| states.include?(s.state) }
    end

    def get_review_submission(review_submission_id)
      submission = @submissions.find { |s| s.id == review_submission_id }
      return nil if submission.nil?

      queue = @submission_poll_states[review_submission_id]
      if queue && !queue.empty?
        submission.state = queue.shift
      end
      submission
    end

    def cancel_review_submission(submission)
      @canceled_submission_ids << submission.id
      submission.state = "CANCELING"
      submission
    end

    def find_ios_builds(_app, version: nil, build_number: nil)
      result = @builds.select { |b| b.pre_release_version&.platform == "IOS" }
      result = result.select { |b| b.pre_release_version&.version == version } if version
      result = result.select { |b| b.version.to_s == build_number.to_s } if build_number
      result
    end

    def recent_ios_builds(_app, limit: 5)
      @builds.select { |b| b.pre_release_version&.platform == "IOS" }.first(limit)
    end

    def find_nightly_builds(_app, version: IosReview::NIGHTLY_APP_VERSION, limit: 100)
      matching = @builds.select do |b|
        b.pre_release_version&.platform == "IOS" && b.pre_release_version&.version == version
      end
      matching.each do |build|
        queue = @nightly_build_poll_states[build.version.to_s]
        next unless queue && !queue.empty?

        next_states = queue.shift
        if next_states.key?(:processing_state)
          build.processing_state = next_states[:processing_state]
        end
        if next_states.key?(:external_build_state)
          build.build_beta_detail = FakeBuildBetaDetail.new(external_build_state: next_states[:external_build_state])
        end
        if next_states.key?(:beta_review_state)
          build.beta_app_review_submission =
            next_states[:beta_review_state] ? FakeBetaAppReviewSubmission.new(beta_review_state: next_states[:beta_review_state]) : nil
        end
      end
      matching.first(limit)
    end

    def expire_build(build)
      @expired_build_numbers << build.version.to_s
      build.expired = true
      build.build_beta_detail = FakeBuildBetaDetail.new(external_build_state: "EXPIRED")
      build
    end
  end

  def setup
    @app = FakeApp.new(id: "app-1", bundle_id: "sh.paseo")
    @ui = FakeUI.new
    @clock = FakeClock.new
    @sleep_fn = lambda { |seconds| @clock.advance(seconds) }
  end

  def make_build(
    version,
    build_number,
    processing_state: "VALID",
    uploaded_date: "2026-11-27T10:00:00Z",
    platform: "IOS",
    expired: false,
    external_build_state: nil,
    beta_review_state: nil
  )
    FakeBuild.new(
      id: "build-#{build_number}",
      version: build_number,
      processing_state: processing_state,
      uploaded_date: uploaded_date,
      expired: expired,
      pre_release_version: FakePreReleaseVersion.new(version: version, platform: platform),
      build_beta_detail: external_build_state ? FakeBuildBetaDetail.new(external_build_state: external_build_state) : nil,
      beta_app_review_submission: beta_review_state ? FakeBetaAppReviewSubmission.new(beta_review_state: beta_review_state) : nil,
    )
  end

  def test_submit_review_skips_when_blocking_version_is_in_flight_by_default
    blocking_states = %w[
      WAITING_FOR_REVIEW
      IN_REVIEW
      PENDING_DEVELOPER_RELEASE
      PENDING_APPLE_RELEASE
      PROCESSING_FOR_DISTRIBUTION
      PROCESSING_FOR_APP_STORE
      WAITING_FOR_EXPORT_COMPLIANCE
      ACCEPTED
    ]

    blocking_states.each do |state|
      ui = FakeUI.new
      in_flight = if state == "PROCESSING_FOR_APP_STORE"
        FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: nil, app_store_state: state)
      else
        FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: state)
      end

      client = FakeClient.new(
        versions: [in_flight],
        builds: [make_build("0.18.1", "18001999")],
      )
      deliver_calls = []

      result = IosReview.submit_review(
        client: client,
        app: @app,
        ui: ui,
        target_version: "0.18.1",
        target_build: "18001999",
        replace_in_review: false,
        deliver_runner: ->(args) { deliver_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )

      assert_equal :skipped, result[:status], "Expected skip for blocking state #{state}"
      assert_equal "0.18.0", result[:in_review_version]
      assert_equal state, result[:in_review_state]
      assert_equal "0.18.1", result[:waiting_version]
      assert_equal "18001999", result[:waiting_build]
      assert_empty client.canceled_submission_ids, "Must never cancel when replace_in_review is false (#{state})"
      assert_empty deliver_calls, "Must not invoke deliver when skipping (#{state})"
      assert_includes ui.importants.first, "IOS_REVIEW_SKIPPED in_review_version=0.18.0 in_review_state=#{state} waiting_version=0.18.1 waiting_build=18001999"
    end
  end

  def test_submit_review_never_sends_deprecated_app_store_state_in_api_filter
    client = FakeClient.new(
      versions: [FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "READY_FOR_DISTRIBUTION")],
      builds: [make_build("0.18.1", "18001999")],
    )

    IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "0.18.1",
      target_build: "18001999",
      replace_in_review: false,
      deliver_runner: ->(_args) {},
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    client.queried_version_state_filters.each do |states|
      refute_includes states, "PROCESSING_FOR_APP_STORE"
      refute_includes states, "READY_FOR_SALE"
    end
  end

  def test_submit_review_skips_and_resolves_latest_testflight_build_when_inputs_unset
    in_flight = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "IN_REVIEW")
    client = FakeClient.new(
      versions: [in_flight],
      builds: [make_build("0.18.2", "18002999")],
    )
    deliver_calls = []

    result = IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "",
      target_build: "",
      replace_in_review: false,
      deliver_runner: ->(args) { deliver_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :skipped, result[:status]
    assert_equal "0.18.2", result[:waiting_version]
    assert_equal "18002999", result[:waiting_build]
    assert_empty client.canceled_submission_ids
    assert_empty deliver_calls
    assert_includes @ui.importants.first, "IOS_REVIEW_SKIPPED in_review_version=0.18.0 in_review_state=IN_REVIEW waiting_version=0.18.2 waiting_build=18002999"
  end

  def test_submit_review_auto_submits_when_slot_is_free
    free_states = %w[
      READY_FOR_DISTRIBUTION
      READY_FOR_SALE
      PREPARE_FOR_SUBMISSION
      DEVELOPER_REJECTED
      REJECTED
      METADATA_REJECTED
    ]

    free_states.each do |state|
      ui = FakeUI.new
      existing = FakeAppStoreVersion.new(
        id: "v-1",
        version_string: "0.18.0",
        app_version_state: state == "READY_FOR_SALE" ? nil : state,
        app_store_state: state == "READY_FOR_SALE" ? state : nil,
      )
      client = FakeClient.new(
        versions: [existing],
        builds: [make_build("0.18.1", "18001999")],
      )
      deliver_calls = []

      result = IosReview.submit_review(
        client: client,
        app: @app,
        ui: ui,
        target_version: "0.18.1",
        target_build: "18001999",
        replace_in_review: false,
        deliver_runner: ->(args) { deliver_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )

      assert_equal :submitted, result[:status], "Expected auto-submit when state is #{state}"
      assert_equal false, result[:reject_if_possible]
      assert_empty client.canceled_submission_ids
      assert_equal [{ app_version: "0.18.1", build_number: "18001999", reject_if_possible: false }], deliver_calls
    end
  end

  def test_submit_review_clears_stale_unresolved_issues_submission_on_rejected_version_by_default
    rejected = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "REJECTED")
    stale_submission = FakeReviewSubmission.new(
      id: "sub-rejected",
      state: "UNRESOLVED_ISSUES",
      app_store_version_for_review: rejected,
    )
    client = FakeClient.new(
      versions: [rejected],
      submissions: [stale_submission],
      builds: [make_build("0.18.1", "18001999")],
      submission_poll_states: { "sub-rejected" => %w[CANCELING COMPLETE] },
      version_poll_states: { "v-1" => %w[REJECTED DEVELOPER_REJECTED] },
    )
    deliver_calls = []

    result = IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "0.18.1",
      target_build: "18001999",
      replace_in_review: false,
      deliver_runner: ->(args) { deliver_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :submitted, result[:status]
    assert_equal false, result[:reject_if_possible]
    assert_equal ["sub-rejected"], client.canceled_submission_ids
    assert_equal "COMPLETE", stale_submission.state
    assert_equal [{ app_version: "0.18.1", build_number: "18001999", reject_if_possible: false }], deliver_calls
  end

  def test_submit_review_skips_if_review_starts_while_waiting_for_build_processing
    processing_build = make_build("0.18.1", "18001999", processing_state: "PROCESSING")
    client = FakeClient.new(versions: [], submissions: [], builds: [processing_build])
    deliver_calls = []

    sleep_and_start_review = lambda do |seconds|
      @clock.advance(seconds)
      processing_build.processing_state = "VALID"
      client.versions << FakeAppStoreVersion.new(id: "v-race", version_string: "0.18.0", app_version_state: "WAITING_FOR_REVIEW")
    end

    result = IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "0.18.1",
      target_build: "18001999",
      replace_in_review: false,
      deliver_runner: ->(args) { deliver_calls << args },
      sleep_fn: sleep_and_start_review,
      clock: @clock,
    )

    assert_equal :skipped, result[:status]
    assert_equal "0.18.0", result[:in_review_version]
    assert_equal "WAITING_FOR_REVIEW", result[:in_review_state]
    assert_empty client.canceled_submission_ids
    assert_empty deliver_calls
    assert_includes @ui.importants.first, "IOS_REVIEW_SKIPPED in_review_version=0.18.0 in_review_state=WAITING_FOR_REVIEW waiting_version=0.18.1 waiting_build=18001999"
  end

  def test_submit_review_with_replace_in_review_cancels_after_validating_build_and_passes_reject_if_possible
    in_flight_version = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "IN_REVIEW")
    submission = FakeReviewSubmission.new(id: "sub-1", state: "IN_REVIEW", app_store_version_for_review: in_flight_version)

    client = FakeClient.new(
      versions: [in_flight_version],
      submissions: [submission],
      builds: [make_build("0.18.1", "18001999", processing_state: "VALID")],
      submission_poll_states: { "sub-1" => %w[CANCELING COMPLETE] },
      version_poll_states: { "v-1" => %w[IN_REVIEW DEVELOPER_REJECTED] },
    )
    deliver_calls = []

    result = IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "0.18.1",
      target_build: "18001999",
      replace_in_review: true,
      deliver_runner: ->(args) { deliver_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :submitted, result[:status]
    assert_equal true, result[:reject_if_possible]
    assert_equal ["sub-1"], client.canceled_submission_ids
    assert_equal "DEVELOPER_REJECTED", in_flight_version.app_version_state
    assert_equal [{ app_version: "0.18.1", build_number: "18001999", reject_if_possible: true }], deliver_calls
  end

  def test_submit_review_with_replace_in_review_does_not_cancel_if_replacement_build_is_invalid
    in_flight_version = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "WAITING_FOR_REVIEW")
    submission = FakeReviewSubmission.new(id: "sub-1", state: "WAITING_FOR_REVIEW", app_store_version_for_review: in_flight_version)

    client = FakeClient.new(
      versions: [in_flight_version],
      submissions: [submission],
      builds: [make_build("0.18.1", "18001999", processing_state: "INVALID")],
    )
    deliver_calls = []

    error = assert_raises(FakeUserError) do
      IosReview.submit_review(
        client: client,
        app: @app,
        ui: @ui,
        target_version: "0.18.1",
        target_build: "18001999",
        replace_in_review: true,
        deliver_runner: ->(args) { deliver_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end

    assert_match(/failed App Store processing/, error.message)
    assert_empty client.canceled_submission_ids, "Must not cancel active review if replacement build is INVALID"
    assert_empty deliver_calls
  end

  def test_cancel_review_cancels_active_submission_and_logs_resulting_state
    in_flight_version = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "WAITING_FOR_REVIEW")
    submission = FakeReviewSubmission.new(id: "sub-99", state: "WAITING_FOR_REVIEW", app_store_version_for_review: in_flight_version)

    client = FakeClient.new(
      versions: [in_flight_version],
      submissions: [submission],
      submission_poll_states: { "sub-99" => %w[CANCELING COMPLETE] },
      version_poll_states: { "v-1" => %w[WAITING_FOR_REVIEW DEVELOPER_REJECTED] },
    )

    result = IosReview.cancel_review(
      client: client,
      app: @app,
      ui: @ui,
      expected_version: "0.18.0",
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :canceled, result[:status]
    assert_equal "0.18.0", result[:version]
    assert_equal "sub-99", result[:submission_id]
    assert_equal "COMPLETE", result[:submission_state]
    assert_equal "DEVELOPER_REJECTED", result[:version_state]
    assert_equal ["sub-99"], client.canceled_submission_ids
    assert_includes @ui.successes.last, "IOS_REVIEW_CANCELED version=0.18.0 submission_id=sub-99 submission_state=COMPLETE version_state=DEVELOPER_REJECTED"
  end

  def test_cancel_review_refuses_on_expected_version_mismatch
    in_flight_version = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.1", app_version_state: "IN_REVIEW")
    submission = FakeReviewSubmission.new(id: "sub-99", state: "IN_REVIEW", app_store_version_for_review: in_flight_version)

    client = FakeClient.new(
      versions: [in_flight_version],
      submissions: [submission],
    )

    error = assert_raises(FakeUserError) do
      IosReview.cancel_review(
        client: client,
        app: @app,
        ui: @ui,
        expected_version: "0.18.0",
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end

    assert_match(/expected version 0\.18\.0.*version 0\.18\.1/i, error.message)
    assert_empty client.canceled_submission_ids
  end

  def test_cancel_review_exits_cleanly_when_no_review_is_in_flight
    client = FakeClient.new(versions: [], submissions: [])

    result = IosReview.cancel_review(
      client: client,
      app: @app,
      ui: @ui,
      expected_version: "0.18.0",
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :noop, result[:status]
    assert_empty client.canceled_submission_ids
    assert_includes @ui.messages.first, "IOS_REVIEW_CANCEL_NOOP reason=no_active_review expected_version=0.18.0"
  end

  def test_cancel_review_errors_clearly_when_version_is_already_pending_release
    pending = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "PENDING_APPLE_RELEASE")
    client = FakeClient.new(versions: [pending], submissions: [])

    error = assert_raises(FakeUserError) do
      IosReview.cancel_review(
        client: client,
        app: @app,
        ui: @ui,
        expected_version: "0.18.0",
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end

    assert_match(/Cannot cancel iOS App Store version 0\.18\.0 \(state: PENDING_APPLE_RELEASE\)/, error.message)
    assert_empty client.canceled_submission_ids
  end

  def test_cancel_review_waits_without_duplicate_cancel_when_already_canceling
    in_flight_version = FakeAppStoreVersion.new(id: "v-1", version_string: "0.18.0", app_version_state: "WAITING_FOR_REVIEW")
    submission = FakeReviewSubmission.new(id: "sub-5", state: "CANCELING", app_store_version_for_review: in_flight_version)

    client = FakeClient.new(
      versions: [in_flight_version],
      submissions: [submission],
      submission_poll_states: { "sub-5" => %w[COMPLETE] },
      version_poll_states: { "v-1" => %w[DEVELOPER_REJECTED] },
    )

    result = IosReview.cancel_review(
      client: client,
      app: @app,
      ui: @ui,
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :canceled, result[:status]
    assert_empty client.canceled_submission_ids
    assert_equal "DEVELOPER_REJECTED", result[:version_state]
  end

  def test_review_status_formats_live_active_submissions_and_top_five_testflight_builds
    live = FakeAppStoreVersion.new(
      id: "v-live",
      version_string: "0.17.1",
      app_version_state: "READY_FOR_DISTRIBUTION",
      build: FakeBuild.new(version: "17001999"),
    )
    active = FakeAppStoreVersion.new(
      id: "v-active",
      version_string: "0.18.0",
      app_version_state: "WAITING_FOR_REVIEW",
      build: FakeBuild.new(version: "18000999"),
    )
    submission = FakeReviewSubmission.new(
      id: "sub-10",
      state: "WAITING_FOR_REVIEW",
      submitted_date: "2026-11-26T12:00:00Z",
      app_store_version_for_review: active,
    )
    builds = [
      make_build("0.18.2", "18002999", processing_state: "PROCESSING", uploaded_date: "2026-11-27T11:00:00Z"),
      make_build("0.18.1", "18001999", processing_state: "VALID", uploaded_date: "2026-11-27T09:00:00Z"),
      make_build("0.18.0", "18000999", processing_state: "VALID", uploaded_date: "2026-11-26T11:30:00Z"),
      make_build("0.18.0", "18000001", processing_state: "VALID", uploaded_date: "2026-11-25T10:00:00Z"),
      make_build("0.17.1", "17001999", processing_state: "VALID", uploaded_date: "2026-11-20T08:00:00Z"),
      make_build("0.17.0", "17000999", processing_state: "VALID", uploaded_date: "2026-11-15T08:00:00Z"),
    ]

    client = FakeClient.new(
      live_version_record: live,
      versions: [live, active],
      submissions: [submission],
      builds: builds,
    )

    result = IosReview.review_status(client: client, app: @app, ui: @ui)
    report = result[:report]

    assert_equal 5, result[:recent_builds].length
    assert_includes report, "=== iOS App Store Review Status (sh.paseo) ==="
    assert_includes report, "version=0.17.1 | state=READY_FOR_DISTRIBUTION | build=17001999"
    assert_includes report, "version=0.18.0 | state=WAITING_FOR_REVIEW | build=18000999"
    assert_includes report, "id=sub-10 | version=0.18.0 | state=WAITING_FOR_REVIEW | submitted_date=2026-11-26T12:00:00Z"
    assert_includes report, "1. version=0.18.2 | build=18002999 | processing_state=PROCESSING | uploaded_date=2026-11-27T11:00:00Z"
    assert_includes report, "5. version=0.17.1 | build=17001999 | processing_state=VALID | uploaded_date=2026-11-20T08:00:00Z"
    refute_includes report, "0.17.0"
  end

  def test_review_status_formats_empty_sections_cleanly
    client = FakeClient.new
    result = IosReview.review_status(client: client, app: @app, ui: @ui)
    report = result[:report]

    assert_equal 4, report.scan("  (none)").length
  end

  def test_submit_review_refuses_explicit_nightly_version
    client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121401")],
    )
    deliver_calls = []

    %w[0.999.0 1.999.0].each do |version|
      error = assert_raises(FakeUserError) do
        IosReview.submit_review(
          client: client,
          app: @app,
          ui: @ui,
          target_version: version,
          target_build: "2026121401",
          replace_in_review: true,
          deliver_runner: ->(args) { deliver_calls << args },
          sleep_fn: @sleep_fn,
          clock: @clock,
        )
      end
      assert_match(/Refusing to submit Nightly iOS version #{Regexp.escape(version)}/i, error.message)
    end
    assert_empty deliver_calls
    assert_empty client.canceled_submission_ids
  end

  def test_submit_review_filters_out_nightly_builds_when_target_version_is_blank
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121401"),
        make_build("0.21.4", "21004999"),
      ],
    )
    deliver_calls = []

    result = IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "",
      target_build: "",
      replace_in_review: false,
      deliver_runner: ->(args) { deliver_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :submitted, result[:status]
    assert_equal "0.21.4", result[:app_version]
    assert_equal "21004999", result[:build_number]
    assert_equal [{ app_version: "0.21.4", build_number: "21004999", reject_if_possible: false }], deliver_calls
  end

  def test_submit_review_waiting_summary_ignores_nightly_builds_when_inputs_unset
    in_flight = FakeAppStoreVersion.new(id: "v-1", version_string: "0.21.3", app_version_state: "IN_REVIEW")
    client = FakeClient.new(
      versions: [in_flight],
      builds: [
        make_build("0.999.0", "2026121401"),
        make_build("0.21.4", "21004999"),
      ],
    )

    result = IosReview.submit_review(
      client: client,
      app: @app,
      ui: @ui,
      target_version: "",
      target_build: "",
      replace_in_review: false,
      deliver_runner: ->(_args) {},
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :skipped, result[:status]
    assert_equal "0.21.4", result[:waiting_version]
    assert_equal "21004999", result[:waiting_build]
  end

  def test_submit_review_never_selects_nightly_build_when_only_nightly_exists
    client = FakeClient.new(builds: [make_build("0.999.0", "2026121401")])
    deliver_calls = []

    error = assert_raises(FakeUserError) do
      IosReview.submit_review(
        client: client,
        app: @app,
        ui: @ui,
        target_version: "",
        target_build: "",
        replace_in_review: false,
        build_timeout_seconds: 30,
        build_poll_interval: 30,
        deliver_runner: ->(args) { deliver_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end

    assert_match(/Timed out waiting for build/i, error.message)
    assert_empty deliver_calls
  end

  def test_check_nightly_review_allows_build_and_reports_non_expired_approved_builds
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121401", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
        make_build("0.999.0", "2026121301", external_build_state: "BETA_APPROVED"),
        make_build("0.999.0", "2026121201", expired: true, external_build_state: "EXPIRED", beta_review_state: "APPROVED"),
        make_build("0.21.4", "21004999", external_build_state: "IN_BETA_TESTING"),
      ],
    )

    result = IosReview.check_nightly_review(client: client, app: @app, ui: @ui)

    assert_equal "ready", result[:status]
    assert_equal "0.999.0", result[:app_version]
    assert_equal true, result[:should_build]
    assert_equal false, result[:review_in_flight]
    assert_equal %w[2026121401 2026121301], result[:approved_builds]
    assert_equal %w[2026121201], result[:terminal_builds]
    assert_empty result[:pending_builds]
    assert_empty result[:expired_builds]
  end

  def test_check_nightly_review_skips_when_review_is_in_flight_and_still_reports_approved_builds
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
        make_build("0.999.0", "2026121401", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )

    result = IosReview.check_nightly_review(
      client: client,
      app: @app,
      ui: @ui,
      replace_pending_review: false,
    )

    assert_equal "skipped_pending_review", result[:status]
    assert_equal false, result[:should_build]
    assert_equal true, result[:review_in_flight]
    assert_equal %w[2026121401], result[:approved_builds]
    assert_equal [{ build_number: "2026121501", state: "WAITING_FOR_REVIEW" }], result[:pending_builds]
    assert_empty client.expired_build_numbers
  end

  def test_check_nightly_review_expires_waiting_builds_when_replace_pending_review_is_true
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
        make_build("0.999.0", "2026121401", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )

    result = IosReview.check_nightly_review(
      client: client,
      app: @app,
      ui: @ui,
      replace_pending_review: true,
    )

    assert_equal "ready", result[:status]
    assert_equal true, result[:should_build]
    assert_equal false, result[:review_in_flight]
    assert_equal %w[2026121501], client.expired_build_numbers
    assert_equal %w[2026121501], result[:expired_builds]
    assert_empty result[:pending_builds]
    assert_equal %w[2026121401], result[:approved_builds]
  end

  def test_check_nightly_review_does_not_expire_in_review_build_even_when_replace_is_true
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "IN_BETA_REVIEW", beta_review_state: "IN_REVIEW"),
      ],
    )

    result = IosReview.check_nightly_review(
      client: client,
      app: @app,
      ui: @ui,
      replace_pending_review: true,
    )

    assert_equal "skipped_pending_review", result[:status]
    assert_equal false, result[:should_build]
    assert_equal true, result[:review_in_flight]
    assert_empty client.expired_build_numbers
    assert_equal [{ build_number: "2026121501", state: "IN_REVIEW" }], result[:pending_builds]
  end

  def test_check_nightly_review_reuses_already_approved_or_pending_target_build_on_retry
    approved_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )
    approved = IosReview.check_nightly_review(
      client: approved_client,
      app: @app,
      ui: @ui,
      target_build_number: "2026121501",
    )
    assert_equal "available", approved[:status]
    assert_equal "2026121501", approved[:build_number]
    assert_equal false, approved[:should_build]
    assert_equal %w[2026121501], approved[:approved_builds]

    pending_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
      ],
    )
    pending = IosReview.check_nightly_review(
      client: pending_client,
      app: @app,
      ui: @ui,
      target_build_number: "2026121501",
      replace_pending_review: false,
    )
    assert_equal "pending_review", pending[:status]
    assert_equal "2026121501", pending[:build_number]
    assert_equal false, pending[:should_build]
  end

  def test_check_nightly_review_resumes_existing_processing_or_valid_target_build_without_rebuilding
    processing_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "PROCESSING", external_build_state: "PROCESSING"),
        make_build("0.999.0", "2026121601", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )
    processing = IosReview.check_nightly_review(
      client: processing_client,
      app: @app,
      ui: @ui,
      target_build_number: "2026121702",
    )
    assert_equal "ready_to_distribute", processing[:status]
    assert_equal "0.999.0", processing[:app_version]
    assert_equal "2026121702", processing[:build_number]
    assert_equal "PROCESSING", processing[:processing_state]
    assert_equal false, processing[:should_build]
    assert_equal false, processing[:review_in_flight]
    assert_equal %w[2026121601], processing[:approved_builds]

    valid_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "READY_FOR_BETA_SUBMISSION"),
        make_build("0.999.0", "2026121601", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )
    valid = IosReview.check_nightly_review(
      client: valid_client,
      app: @app,
      ui: @ui,
      target_build_number: "2026121702",
    )
    assert_equal "ready_to_distribute", valid[:status]
    assert_equal "2026121702", valid[:build_number]
    assert_equal "VALID", valid[:processing_state]
    assert_equal false, valid[:should_build]
    assert_equal false, valid[:review_in_flight]

    blocked_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "READY_FOR_BETA_SUBMISSION"),
        make_build("0.999.0", "2026121701", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
      ],
    )
    blocked = IosReview.check_nightly_review(
      client: blocked_client,
      app: @app,
      ui: @ui,
      target_build_number: "2026121702",
      replace_pending_review: false,
    )
    assert_equal "skipped_pending_review", blocked[:status]
    assert_equal false, blocked[:should_build]
    assert_equal true, blocked[:review_in_flight]

    replace_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "READY_FOR_BETA_SUBMISSION"),
        make_build("0.999.0", "2026121701", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
      ],
    )
    replaced = IosReview.check_nightly_review(
      client: replace_client,
      app: @app,
      ui: @ui,
      target_build_number: "2026121702",
      replace_pending_review: true,
    )
    assert_equal "ready_to_distribute", replaced[:status]
    assert_equal false, replaced[:should_build]
    assert_equal %w[2026121701], replace_client.expired_build_numbers
  end

  def test_check_nightly_review_fails_fast_when_target_build_failed_processing
    %w[INVALID FAILED].each do |state|
      client = FakeClient.new(
        builds: [
          make_build("0.999.0", "2026121702", processing_state: state),
        ],
      )
      error = assert_raises(FakeUserError) do
        IosReview.check_nightly_review(
          client: client,
          app: @app,
          ui: @ui,
          target_build_number: "2026121702",
        )
      end
      assert_match(/ITMS-90189|#{state}/i, error.message)
    end
  end

  def test_distribute_existing_nightly_build_waits_for_processing_then_distributes_to_paseo_beta
    assert_equal 3600, IosReview::DEFAULT_NIGHTLY_PROCESSING_TIMEOUT_SECONDS

    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "PROCESSING", external_build_state: "PROCESSING"),
      ],
      nightly_build_poll_states: {
        "2026121702" => [
          { processing_state: "PROCESSING", external_build_state: "PROCESSING" },
          { processing_state: "VALID", external_build_state: "PROCESSING" },
          { processing_state: "VALID", external_build_state: "READY_FOR_BETA_SUBMISSION" },
        ],
      },
    )
    pilot_calls = []

    result = IosReview.distribute_existing_nightly_build(
      client: client,
      app: @app,
      ui: @ui,
      build_number: "2026121702",
      changelog: "Nightly 0.21.7-nightly.20261217.2 (abcdef1)\n\nSince Stable (0.21.6):\n- Fix iOS (#123)",
      pilot_runner: ->(args) { pilot_calls << args },
      timeout_seconds: 3600,
      poll_interval: 30,
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :distributed, result[:status]
    assert_equal "0.999.0", result[:app_version]
    assert_equal "2026121702", result[:build_number]
    assert_equal 1, pilot_calls.length
    assert_equal "0.999.0", pilot_calls.first[:app_version]
    assert_equal "2026121702", pilot_calls.first[:build_number]
    assert_equal ["Paseo Beta"], pilot_calls.first[:groups]
    assert_equal "Nightly 0.21.7-nightly.20261217.2 (abcdef1)\n\nSince Stable (0.21.6):\n- Fix iOS (#123)", pilot_calls.first[:changelog]
    assert_operator pilot_calls.first[:wait_processing_timeout_duration], :>=, 60
    assert_equal 1_060, @clock.now
  end

  def test_distribute_existing_nightly_build_distributes_already_valid_build_immediately
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "READY_FOR_BETA_SUBMISSION"),
      ],
    )
    pilot_calls = []

    result = IosReview.distribute_existing_nightly_build(
      client: client,
      app: @app,
      ui: @ui,
      build_number: "2026121702",
      changelog: "Nightly notes",
      pilot_runner: ->(args) { pilot_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal :distributed, result[:status]
    assert_equal 1_000, @clock.now
    assert_equal 1, pilot_calls.length
    assert_equal "0.999.0", pilot_calls.first[:app_version]
    assert_equal "2026121702", pilot_calls.first[:build_number]
    assert_equal ["Paseo Beta"], pilot_calls.first[:groups]
    assert_equal "Nightly notes", pilot_calls.first[:changelog]
  end

  def test_distribute_existing_nightly_build_skips_pilot_when_already_available_or_pending_review
    available_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )
    pilot_calls = []
    available = IosReview.distribute_existing_nightly_build(
      client: available_client,
      app: @app,
      ui: @ui,
      build_number: "2026121702",
      changelog: "Nightly notes",
      pilot_runner: ->(args) { pilot_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )
    assert_equal :already_available, available[:status]
    assert_empty pilot_calls

    pending_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
      ],
    )
    pending = IosReview.distribute_existing_nightly_build(
      client: pending_client,
      app: @app,
      ui: @ui,
      build_number: "2026121702",
      changelog: "Nightly notes",
      pilot_runner: ->(args) { pilot_calls << args },
      sleep_fn: @sleep_fn,
      clock: @clock,
    )
    assert_equal :already_pending_review, pending[:status]
    assert_empty pilot_calls
  end

  def test_distribute_existing_nightly_build_errors_on_terminal_timeout_or_concurrent_review
    pilot_calls = []

    invalid_client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121702", processing_state: "INVALID")],
    )
    invalid_err = assert_raises(FakeUserError) do
      IosReview.distribute_existing_nightly_build(
        client: invalid_client,
        app: @app,
        ui: @ui,
        build_number: "2026121702",
        changelog: "Notes",
        pilot_runner: ->(args) { pilot_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/failed App Store Connect processing/i, invalid_err.message)

    rejected_client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121702", external_build_state: "BETA_REJECTED", beta_review_state: "REJECTED")],
    )
    rejected_err = assert_raises(FakeUserError) do
      IosReview.distribute_existing_nightly_build(
        client: rejected_client,
        app: @app,
        ui: @ui,
        build_number: "2026121702",
        changelog: "Notes",
        pilot_runner: ->(args) { pilot_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/rejected/i, rejected_err.message)

    expired_client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121702", expired: true, external_build_state: "EXPIRED")],
    )
    expired_err = assert_raises(FakeUserError) do
      IosReview.distribute_existing_nightly_build(
        client: expired_client,
        app: @app,
        ui: @ui,
        build_number: "2026121702",
        changelog: "Notes",
        pilot_runner: ->(args) { pilot_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/expired/i, expired_err.message)

    timeout_client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121702", processing_state: "PROCESSING", external_build_state: "PROCESSING")],
    )
    timeout_err = assert_raises(FakeUserError) do
      IosReview.distribute_existing_nightly_build(
        client: timeout_client,
        app: @app,
        ui: @ui,
        build_number: "2026121702",
        changelog: "Notes",
        pilot_runner: ->(args) { pilot_calls << args },
        timeout_seconds: 60,
        poll_interval: 30,
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/Timed out waiting/i, timeout_err.message)

    concurrent_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121702", processing_state: "VALID", external_build_state: "READY_FOR_BETA_SUBMISSION"),
        make_build("0.999.0", "2026121701", external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW"),
      ],
    )
    concurrent_err = assert_raises(FakeUserError) do
      IosReview.distribute_existing_nightly_build(
        client: concurrent_client,
        app: @app,
        ui: @ui,
        build_number: "2026121702",
        changelog: "Notes",
        pilot_runner: ->(args) { pilot_calls << args },
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/another Nightly iOS build.*in Beta App Review/i, concurrent_err.message)
    assert_empty pilot_calls
  end

  def test_check_nightly_review_fails_fast_when_target_build_is_rejected_or_expired
    rejected_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "BETA_REJECTED", beta_review_state: "REJECTED"),
      ],
    )
    rejected_error = assert_raises(FakeUserError) do
      IosReview.check_nightly_review(
        client: rejected_client,
        app: @app,
        ui: @ui,
        target_build_number: "2026121501",
      )
    end
    assert_match(/ITMS-90189|rejected/i, rejected_error.message)

    expired_client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", expired: true, external_build_state: "EXPIRED"),
      ],
    )
    expired_error = assert_raises(FakeUserError) do
      IosReview.check_nightly_review(
        client: expired_client,
        app: @app,
        ui: @ui,
        target_build_number: "2026121501",
      )
    end
    assert_match(/ITMS-90189|expired/i, expired_error.message)
  end

  def test_ready_for_beta_testing_classifies_as_available_and_verify_timeout_is_180s
    assert_equal 180, IosReview::DEFAULT_NIGHTLY_VERIFY_TIMEOUT_SECONDS

    ready_testing = make_build("0.999.0", "2026121501", external_build_state: "READY_FOR_BETA_TESTING")
    assert_equal :available, IosReview.classify_nightly_beta_build(ready_testing)[:state]

    ready_submission = make_build("0.999.0", "2026121502", external_build_state: "READY_FOR_BETA_SUBMISSION")
    assert_equal :processing, IosReview.classify_nightly_beta_build(ready_submission)[:state]

    %w[INVALID FAILED].each do |state|
      failed = make_build("0.999.0", "2026121503", processing_state: state)
      classified = IosReview.classify_nightly_beta_build(failed)
      assert_equal :invalid_processing, classified[:state]
      assert_equal state, classified[:processing_state]
    end
  end

  class FakeConnectApiResponse
    def initialize(pages, index = 0)
      @pages = pages
      @index = index
    end

    def to_models
      @pages[@index] || []
    end

    def next_page
      return nil if @index + 1 >= @pages.length

      FakeConnectApiResponse.new(@pages, @index + 1)
    end
  end

  def test_spaceship_client_find_ios_builds_filters_nightly_before_limiting_behind_60_nightlies
    nightly_builds = (1..60).map do |i|
      make_build("0.999.0", (2026120100 + i).to_s)
    end
    stable_build = make_build("0.21.4", "21004999")
    all_builds = nightly_builds + [stable_build]

    fake_api = Object.new
    fake_api.define_singleton_method(:get_builds) do |filter:, includes:, sort:, limit:|
      raise "unexpected filter" unless filter[:app] == "app-1"
      raise "unexpected includes" unless includes == "preReleaseVersion"
      raise "unexpected sort" unless sort == "-uploadedDate"

      pages = all_builds.each_slice(limit).to_a
      FakeConnectApiResponse.new(pages)
    end

    client = IosReview::SpaceshipClient.new(api: fake_api)

    # find_ios_builds with blank version/build filters out 0.999.0 before applying limit.
    found = client.find_ios_builds(@app, version: nil, build_number: nil)
    assert_equal ["21004999"], found.map(&:version)

    # review_status uses recent_ios_builds, which still shows recent 0.999.0 Nightly builds.
    recent = client.recent_ios_builds(@app, limit: 5)
    assert_equal 5, recent.length
    assert recent.all? { |b| b.pre_release_version.version == "0.999.0" }
  end

  def test_verify_nightly_beta_state_reports_available_immediately
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "IN_BETA_TESTING"),
        make_build("0.999.0", "2026121401", external_build_state: "IN_BETA_TESTING", beta_review_state: "APPROVED"),
      ],
    )

    result = IosReview.verify_nightly_beta_state(
      client: client,
      app: @app,
      ui: @ui,
      build_number: "2026121501",
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal "available", result[:status]
    assert_equal "0.999.0", result[:app_version]
    assert_equal "2026121501", result[:build_number]
    assert_equal %w[2026121501 2026121401], result[:approved_builds]
  end

  def test_verify_nightly_beta_state_polls_past_processing_and_reports_pending_review
    client = FakeClient.new(
      builds: [
        make_build("0.999.0", "2026121501", external_build_state: "READY_FOR_BETA_SUBMISSION"),
      ],
      nightly_build_poll_states: {
        "2026121501" => [
          { external_build_state: "READY_FOR_BETA_SUBMISSION", beta_review_state: nil },
          { external_build_state: "WAITING_FOR_BETA_REVIEW", beta_review_state: "WAITING_FOR_REVIEW" },
        ],
      },
    )

    result = IosReview.verify_nightly_beta_state(
      client: client,
      app: @app,
      ui: @ui,
      build_number: "2026121501",
      timeout_seconds: 60,
      poll_interval: 10,
      sleep_fn: @sleep_fn,
      clock: @clock,
    )

    assert_equal "pending_review", result[:status]
    assert_equal "0.999.0", result[:app_version]
    assert_equal "2026121501", result[:build_number]
    assert_equal "WAITING_FOR_REVIEW", result[:beta_review_state]
  end

  def test_verify_nightly_beta_state_errors_on_rejected_or_missing_build
    rejected_client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121501", external_build_state: "BETA_REJECTED", beta_review_state: "REJECTED")],
    )
    error = assert_raises(FakeUserError) do
      IosReview.verify_nightly_beta_state(
        client: rejected_client,
        app: @app,
        ui: @ui,
        build_number: "2026121501",
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/rejected/i, error.message)

    missing_client = FakeClient.new(builds: [])
    missing_error = assert_raises(FakeUserError) do
      IosReview.verify_nightly_beta_state(
        client: missing_client,
        app: @app,
        ui: @ui,
        build_number: "2026121501",
        timeout_seconds: 10,
        poll_interval: 10,
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/not found/i, missing_error.message)

    invalid_client = FakeClient.new(
      builds: [make_build("0.999.0", "2026121501", processing_state: "FAILED")],
    )
    invalid_error = assert_raises(FakeUserError) do
      IosReview.verify_nightly_beta_state(
        client: invalid_client,
        app: @app,
        ui: @ui,
        build_number: "2026121501",
        sleep_fn: @sleep_fn,
        clock: @clock,
      )
    end
    assert_match(/failed App Store Connect processing/i, invalid_error.message)
  end
end
