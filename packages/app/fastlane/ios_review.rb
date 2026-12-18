# frozen_string_literal: true

require "json"

module IosReview
  PLATFORM_IOS = "IOS"
  NIGHTLY_APP_VERSION = "0.999.0"
  NIGHTLY_RESERVED_VERSION_PATTERN = /\A\d+\.999\.\d+\z/
  NIGHTLY_EXTERNAL_GROUPS = ["Paseo Beta"].freeze
  NIGHTLY_AVAILABLE_EXTERNAL_STATES = %w[
    IN_BETA_TESTING
    BETA_APPROVED
    READY_FOR_BETA_TESTING
  ].freeze
  DEFAULT_NIGHTLY_PROCESSING_TIMEOUT_SECONDS = 60 * 60
  DEFAULT_NIGHTLY_VERIFY_TIMEOUT_SECONDS = 180
  DEFAULT_NIGHTLY_VERIFY_POLL_INTERVAL = 10

  # Valid App Store Connect API v1 filter[appVersionState] values (fastlane 2.241.1
  # Spaceship::ConnectAPI::AppStoreVersion::AppVersionState) that block a new
  # App Store review submission.
  BLOCKING_API_VERSION_STATES = %w[
    WAITING_FOR_REVIEW
    IN_REVIEW
    PENDING_DEVELOPER_RELEASE
    PENDING_APPLE_RELEASE
    PROCESSING_FOR_DISTRIBUTION
    WAITING_FOR_EXPORT_COMPLIANCE
    ACCEPTED
  ].freeze

  # In-memory check also recognizes the deprecated AppStoreState alias
  # PROCESSING_FOR_APP_STORE (never sent in filter[appVersionState]).
  BLOCKING_VERSION_STATES = (BLOCKING_API_VERSION_STATES + %w[
    PROCESSING_FOR_APP_STORE
  ]).freeze

  # Valid filter[appVersionState] values shown in review_status under active/pending versions.
  ACTIVE_API_VERSION_STATES = (BLOCKING_API_VERSION_STATES + %w[
    PREPARE_FOR_SUBMISSION
    READY_FOR_REVIEW
    DEVELOPER_REJECTED
    REJECTED
    METADATA_REJECTED
    INVALID_BINARY
  ]).freeze

  # ReviewSubmission states representing an active submission already in Apple's queue
  # (or mid-cancellation). UNRESOLVED_ISSUES is intentionally excluded here so a
  # rejected version's free slot is not treated as an in-flight review; stale
  # UNRESOLVED_ISSUES submissions are cleared separately right before deliver runs.
  IN_FLIGHT_SUBMISSION_STATES = %w[
    WAITING_FOR_REVIEW
    IN_REVIEW
    CANCELING
  ].freeze

  UNRESOLVED_SUBMISSION_STATES = %w[
    UNRESOLVED_ISSUES
  ].freeze

  # ReviewSubmission states that can be cancelled via ReviewSubmission#cancel_submission
  # (or waited on if already CANCELING).
  CANCELLABLE_SUBMISSION_STATES = %w[
    WAITING_FOR_REVIEW
    IN_REVIEW
    UNRESOLVED_ISSUES
    CANCELING
  ].freeze

  STATUS_SUBMISSION_STATES = %w[
    WAITING_FOR_REVIEW
    IN_REVIEW
    UNRESOLVED_ISSUES
    CANCELING
    READY_FOR_REVIEW
  ].freeze

  DEFAULT_BUILD_TIMEOUT_SECONDS = 30 * 60
  DEFAULT_BUILD_POLL_INTERVAL = 30
  DEFAULT_CANCEL_TIMEOUT_SECONDS = 5 * 60
  DEFAULT_CANCEL_POLL_INTERVAL = 15

  # Thin adapter around Spaceship::ConnectAPI (fastlane 2.241.1).
  # Injected into IosReview operations so all workflow logic is unit-testable
  # against in-memory fakes without requiring live ASC credentials.
  class SpaceshipClient
    def initialize(api: nil)
      @api = api
    end

    def authenticate!(key_id:, issuer_id:, key_filepath:)
      require "spaceship"
      Spaceship::ConnectAPI.token = Spaceship::ConnectAPI::Token.create(
        key_id: key_id,
        issuer_id: issuer_id,
        filepath: key_filepath,
      )
    end

    def find_app(bundle_id)
      Spaceship::ConnectAPI::App.find(bundle_id)
    end

    def live_version(app)
      app.get_live_app_store_version(platform: PLATFORM_IOS, includes: "build")
    end

    def ios_versions(app, states:)
      app.get_app_store_versions(
        filter: {
          platform: PLATFORM_IOS,
          appVersionState: states.join(","),
        },
        includes: "build",
      )
    end

    def get_app_store_version(app_store_version_id)
      Spaceship::ConnectAPI::AppStoreVersion.get(
        app_store_version_id: app_store_version_id,
        includes: "build",
      )
    end

    def review_submissions(app, states:)
      app.get_review_submissions(
        filter: {
          platform: PLATFORM_IOS,
          state: states.join(","),
        },
        includes: "appStoreVersionForReview",
      )
    end

    def get_review_submission(review_submission_id)
      Spaceship::ConnectAPI::ReviewSubmission.get(
        review_submission_id: review_submission_id,
        includes: "appStoreVersionForReview",
      )
    end

    def cancel_review_submission(submission)
      submission.cancel_submission
    end

    def find_ios_builds(app, version: nil, build_number: nil)
      if version.nil? && build_number.nil?
        return recent_ios_builds(app, limit: 25, exclude_nightly: true)
      end

      Spaceship::ConnectAPI::Build.all(
        app_id: app.id,
        version: version,
        build_number: build_number,
        platform: PLATFORM_IOS,
        sort: "-uploadedDate",
        limit: 100,
      )
    end

    def recent_ios_builds(app, limit: 5, exclude_nightly: false)
      api = @api || Spaceship::ConnectAPI
      fetch_limit = [limit * 4, 50].max
      resp = api.get_builds(
        filter: { app: app.id },
        includes: "preReleaseVersion",
        sort: "-uploadedDate",
        limit: fetch_limit,
      )
      builds = []
      until resp.nil?
        resp.to_models.each do |b|
          next unless b.pre_release_version&.platform == PLATFORM_IOS
          next if exclude_nightly && IosReview.nightly_app_version?(b.pre_release_version&.version)

          builds << b
          return builds if builds.length >= limit
        end
        resp = resp.next_page
      end
      builds
    end

    def find_nightly_builds(app, version: NIGHTLY_APP_VERSION, limit: 100)
      Spaceship::ConnectAPI::Build.all(
        app_id: app.id,
        version: version,
        platform: PLATFORM_IOS,
        includes: "preReleaseVersion,buildBetaDetail,betaAppReviewSubmission",
        sort: "-uploadedDate",
        limit: limit,
      )
    end

    def expire_build(build)
      build.expire!
    end
  end

  module_function

  def parse_bool(value)
    value.to_s.strip.casecmp("true").zero?
  end

  def normalize_optional_string(value)
    str = value.to_s.strip
    str.empty? ? nil : str
  end

  def nightly_app_version?(version)
    str = normalize_optional_string(version)
    return false if str.nil?

    str == NIGHTLY_APP_VERSION || NIGHTLY_RESERVED_VERSION_PATTERN.match?(str)
  end

  def guard_against_nightly_app_store_submission!(version, ui:)
    return unless nightly_app_version?(version)

    ui.user_error!(
      "Refusing to submit Nightly iOS version #{version} to App Store Review. " \
      "Nightly builds (0.999.0 / minor 999) are TestFlight-only and must never be submitted to the App Store.",
    )
  end

  def version_state(version)
    return nil if version.nil?

    state = version.respond_to?(:app_version_state) ? version.app_version_state : nil
    state = nil if state.to_s.strip.empty?
    return state unless state.nil?

    fallback = version.respond_to?(:app_store_state) ? version.app_store_state : nil
    fallback.to_s.strip.empty? ? nil : fallback
  end

  def blocking_version_state?(state)
    BLOCKING_VERSION_STATES.include?(state.to_s)
  end

  def sort_versions_descending(versions)
    versions.sort_by do |version|
      begin
        Gem::Version.new(version.version_string.to_s)
      rescue ArgumentError
        Gem::Version.new("0")
      end
    end.reverse
  end

  def find_blocking_review(client:, app:)
    versions = client.ios_versions(app, states: BLOCKING_API_VERSION_STATES)
      .select { |v| blocking_version_state?(version_state(v)) }

    if !versions.empty?
      version = sort_versions_descending(versions).first
      return {
        source: :app_store_version,
        version: version.version_string,
        state: version_state(version),
        build: version.respond_to?(:build) ? version.build&.version : nil,
        version_record: version,
      }
    end

    submissions = client.review_submissions(app, states: IN_FLIGHT_SUBMISSION_STATES)
      .select { |s| IN_FLIGHT_SUBMISSION_STATES.include?(s.state.to_s) }

    if !submissions.empty?
      submission = submissions.first
      assoc_version = submission.respond_to?(:app_store_version_for_review) ? submission.app_store_version_for_review : nil
      return {
        source: :review_submission,
        version: assoc_version&.version_string || "unknown",
        state: submission.state,
        build: assoc_version&.respond_to?(:build) ? assoc_version.build&.version : nil,
        submission: submission,
        version_record: assoc_version,
      }
    end

    nil
  end

  def wait_for_valid_build(
    client:,
    app:,
    target_version:,
    target_build:,
    ui:,
    timeout_seconds: DEFAULT_BUILD_TIMEOUT_SECONDS,
    poll_interval: DEFAULT_BUILD_POLL_INTERVAL,
    sleep_fn: Kernel.method(:sleep),
    clock: Time.method(:now)
  )
    guard_against_nightly_app_store_submission!(target_version, ui: ui) if target_version

    if target_version
      ui.message("Targeting App Store version #{target_version}#{target_build ? " build #{target_build}" : ""} from workflow input")
    else
      ui.message("No APP_VERSION provided; selecting the most recently uploaded non-Nightly iOS build")
    end

    deadline = clock.call + timeout_seconds
    loop do
      builds = client.find_ios_builds(app, version: target_version, build_number: target_build)
        .select { |b| b.pre_release_version&.platform == PLATFORM_IOS }
      if target_version
        builds = builds.select { |b| b.pre_release_version&.version == target_version }
      else
        builds = builds.reject { |b| nightly_app_version?(b.pre_release_version&.version) }
      end
      builds = builds.select { |b| b.version.to_s == target_build.to_s } if target_build

      build = builds.first
      if build.nil?
        if clock.call >= deadline
          ui.user_error!("Timed out waiting for build to appear on App Store Connect.")
        end
        ui.message("No matching iOS build visible on App Store Connect yet; waiting...")
        sleep_fn.call(poll_interval)
        next
      end

      state = build.processing_state
      ui.message("Build #{build.pre_release_version.version} (#{build.version}) processing state: #{state || 'unknown'}")
      return build if state == "VALID"

      if state == "INVALID" || state == "FAILED"
        ui.user_error!("Build #{build.version} failed App Store processing (state: #{state}).")
      end

      if clock.call >= deadline
        ui.user_error!("Timed out waiting for build #{build.version} to finish processing on App Store Connect.")
      end
      sleep_fn.call(poll_interval)
    end
  end

  def resolve_waiting_build_summary(client:, app:, target_version:, target_build:)
    return [target_version, target_build] if target_version && target_build

    builds = client.find_ios_builds(app, version: target_version, build_number: target_build)
      .select { |b| b.pre_release_version&.platform == PLATFORM_IOS }
    if target_version
      builds = builds.select { |b| b.pre_release_version&.version == target_version }
    else
      builds = builds.reject { |b| nightly_app_version?(b.pre_release_version&.version) }
    end
    builds = builds.select { |b| b.version.to_s == target_build.to_s } if target_build
    latest = builds.first

    [
      target_version || latest&.pre_release_version&.version || "unknown",
      target_build || latest&.version&.to_s || "unknown",
    ]
  end

  def submit_review(
    client:,
    app:,
    ui:,
    deliver_runner:,
    target_version: nil,
    target_build: nil,
    replace_in_review: false,
    build_timeout_seconds: DEFAULT_BUILD_TIMEOUT_SECONDS,
    build_poll_interval: DEFAULT_BUILD_POLL_INTERVAL,
    cancel_timeout_seconds: DEFAULT_CANCEL_TIMEOUT_SECONDS,
    cancel_poll_interval: DEFAULT_CANCEL_POLL_INTERVAL,
    sleep_fn: Kernel.method(:sleep),
    clock: Time.method(:now)
  )
    target_version = normalize_optional_string(target_version)
    target_build = normalize_optional_string(target_build)

    guard_against_nightly_app_store_submission!(target_version, ui: ui) if target_version

    blocking = find_blocking_review(client: client, app: app)

    if blocking && !replace_in_review
      return emit_skipped_result(
        client: client,
        app: app,
        ui: ui,
        blocking: blocking,
        target_version: target_version,
        target_build: target_build,
      )
    end

    valid_build = wait_for_valid_build(
      client: client,
      app: app,
      target_version: target_version,
      target_build: target_build,
      ui: ui,
      timeout_seconds: build_timeout_seconds,
      poll_interval: build_poll_interval,
      sleep_fn: sleep_fn,
      clock: clock,
    )

    app_version = valid_build.pre_release_version.version
    build_number = valid_build.version.to_s
    guard_against_nightly_app_store_submission!(app_version, ui: ui)

    if replace_in_review
      cancel_result = cancel_review(
        client: client,
        app: app,
        ui: ui,
        expected_version: nil,
        timeout_seconds: cancel_timeout_seconds,
        poll_interval: cancel_poll_interval,
        sleep_fn: sleep_fn,
        clock: clock,
      )
      if cancel_result[:status] == :canceled
        ui.message("Proceeding to submit replacement build #{build_number} as App Store version #{app_version}")
      end
    else
      # Re-check after waiting for TestFlight processing so a review submitted
      # in the meantime is never disturbed.
      post_wait_blocking = find_blocking_review(client: client, app: app)
      if post_wait_blocking
        return emit_skipped_result(
          client: client,
          app: app,
          ui: ui,
          blocking: post_wait_blocking,
          target_version: app_version,
          target_build: build_number,
        )
      end

      # Fastlane's Deliver::SubmitForReview#create_review_submission fails if a
      # prior rejected ReviewSubmission remains in UNRESOLVED_ISSUES. Clear only
      # UNRESOLVED_ISSUES submissions here while keeping reject_if_possible: false
      # so an in-flight WAITING_FOR_REVIEW or IN_REVIEW submission is never cancelled.
      clear_unresolved_issues_submissions(
        client: client,
        app: app,
        ui: ui,
        timeout_seconds: cancel_timeout_seconds,
        poll_interval: cancel_poll_interval,
        sleep_fn: sleep_fn,
        clock: clock,
      )
    end

    ui.message("Submitting build #{build_number} as App Store version #{app_version} for review (reject_if_possible=#{replace_in_review})")
    deliver_runner.call(
      app_version: app_version,
      build_number: build_number,
      reject_if_possible: replace_in_review,
    )

    {
      status: :submitted,
      app_version: app_version,
      build_number: build_number,
      reject_if_possible: replace_in_review,
    }
  end

  def emit_skipped_result(client:, app:, ui:, blocking:, target_version:, target_build:)
    waiting_version, waiting_build = resolve_waiting_build_summary(
      client: client,
      app: app,
      target_version: target_version,
      target_build: target_build,
    )
    summary = "IOS_REVIEW_SKIPPED in_review_version=#{blocking[:version]} in_review_state=#{blocking[:state]} waiting_version=#{waiting_version} waiting_build=#{waiting_build}"
    ui.important(summary)
    ui.message(
      "Leaving iOS App Store version #{blocking[:version]} (#{blocking[:state]}) untouched. " \
      "TestFlight build #{waiting_version} (#{waiting_build}) is ready to submit later via " \
      "resubmit-ios-review.yml (or with replace_in_review=true to replace the in-flight review).",
    )
    {
      status: :skipped,
      summary: summary,
      in_review_version: blocking[:version],
      in_review_state: blocking[:state],
      waiting_version: waiting_version,
      waiting_build: waiting_build,
    }
  end

  def clear_unresolved_issues_submissions(
    client:,
    app:,
    ui:,
    timeout_seconds: DEFAULT_CANCEL_TIMEOUT_SECONDS,
    poll_interval: DEFAULT_CANCEL_POLL_INTERVAL,
    sleep_fn: Kernel.method(:sleep),
    clock: Time.method(:now)
  )
    stale_submissions = client.review_submissions(app, states: UNRESOLVED_SUBMISSION_STATES)
      .select { |s| UNRESOLVED_SUBMISSION_STATES.include?(s.state.to_s) }

    stale_submissions.each do |submission|
      assoc_version = submission.respond_to?(:app_store_version_for_review) ? submission.app_store_version_for_review : nil
      ui.message(
        "Clearing stale rejected review submission #{submission.id} " \
        "(version #{assoc_version&.version_string || 'unknown'}, state: #{submission.state}) before submitting...",
      )
      client.cancel_review_submission(submission)
      wait_for_submission_cancellation(
        client: client,
        submission: submission,
        assoc_version: assoc_version,
        ui: ui,
        timeout_seconds: timeout_seconds,
        poll_interval: poll_interval,
        sleep_fn: sleep_fn,
        clock: clock,
      )
    end
  end

  def wait_for_submission_cancellation(
    client:,
    submission:,
    assoc_version:,
    ui:,
    timeout_seconds:,
    poll_interval:,
    sleep_fn:,
    clock:
  )
    deadline = clock.call + timeout_seconds
    final_submission_state = submission.state
    final_version_state = version_state(assoc_version)

    loop do
      refreshed = client.get_review_submission(submission.id)
      final_submission_state = refreshed ? refreshed.state : "COMPLETE"
      submission_done = refreshed.nil? || !CANCELLABLE_SUBMISSION_STATES.include?(refreshed.state.to_s)

      version_done = true
      if assoc_version&.id
        refreshed_version = client.get_app_store_version(assoc_version.id)
        final_version_state = version_state(refreshed_version) || final_version_state
        version_done = !%w[WAITING_FOR_REVIEW IN_REVIEW].include?(final_version_state.to_s)
      end

      return [final_submission_state, final_version_state] if submission_done && version_done

      if clock.call >= deadline
        ui.user_error!(
          "Timed out waiting for iOS review submission #{submission.id} cancellation to complete " \
          "(submission_state=#{final_submission_state}, version_state=#{final_version_state || 'unknown'}).",
        )
      end

      ui.message("Waiting for cancellation to take effect (submission=#{final_submission_state}, version=#{final_version_state || 'unknown'})...")
      sleep_fn.call(poll_interval)
    end
  end

  def cancel_review(
    client:,
    app:,
    ui:,
    expected_version: nil,
    timeout_seconds: DEFAULT_CANCEL_TIMEOUT_SECONDS,
    poll_interval: DEFAULT_CANCEL_POLL_INTERVAL,
    sleep_fn: Kernel.method(:sleep),
    clock: Time.method(:now)
  )
    expected_version = normalize_optional_string(expected_version)

    submissions = client.review_submissions(app, states: CANCELLABLE_SUBMISSION_STATES)
      .select { |s| CANCELLABLE_SUBMISSION_STATES.include?(s.state.to_s) }
    blocking_versions = client.ios_versions(app, states: BLOCKING_API_VERSION_STATES)
      .select { |v| blocking_version_state?(version_state(v)) }

    if submissions.empty?
      non_cancellable = sort_versions_descending(blocking_versions).first
      if non_cancellable
        state = version_state(non_cancellable)
        ui.user_error!(
          "Cannot cancel iOS App Store version #{non_cancellable.version_string} (state: #{state}): " \
          "no cancellable review submission is in progress on App Store Connect.",
        )
      end

      suffix = expected_version ? " expected_version=#{expected_version}" : ""
      summary = "IOS_REVIEW_CANCEL_NOOP reason=no_active_review#{suffix}"
      ui.message(summary)
      ui.message("No iOS App Store review submission is currently in flight.")
      return { status: :noop, summary: summary }
    end

    submission = submissions.first
    assoc_version = submission.respond_to?(:app_store_version_for_review) ? submission.app_store_version_for_review : nil
    if assoc_version.nil?
      assoc_version = sort_versions_descending(blocking_versions).find do |v|
        %w[WAITING_FOR_REVIEW IN_REVIEW].include?(version_state(v))
      end
    end

    active_version = assoc_version&.version_string
    if expected_version && active_version != expected_version
      ui.user_error!(
        "Refusing to cancel iOS review: expected version #{expected_version}, " \
        "but active review submission #{submission.id} is for version #{active_version || 'unknown'} (state: #{submission.state}).",
      )
    end

    if submission.state == "CANCELING"
      ui.message("Review submission #{submission.id} (version #{active_version || 'unknown'}) is already CANCELING; waiting for completion...")
    else
      ui.message("Cancelling iOS review submission #{submission.id} for version #{active_version || 'unknown'} (state: #{submission.state})...")
      client.cancel_review_submission(submission)
    end

    final_submission_state, final_version_state = wait_for_submission_cancellation(
      client: client,
      submission: submission,
      assoc_version: assoc_version,
      ui: ui,
      timeout_seconds: timeout_seconds,
      poll_interval: poll_interval,
      sleep_fn: sleep_fn,
      clock: clock,
    )

    summary = "IOS_REVIEW_CANCELED version=#{active_version || 'unknown'} submission_id=#{submission.id} submission_state=#{final_submission_state} version_state=#{final_version_state || 'unknown'}"
    ui.success(summary)

    {
      status: :canceled,
      summary: summary,
      version: active_version,
      submission_id: submission.id,
      submission_state: final_submission_state,
      version_state: final_version_state,
    }
  end

  def review_status(client:, app:, ui:, app_identifier: "sh.paseo", recent_build_limit: 5)
    live = client.live_version(app)
    active_versions = sort_versions_descending(
      client.ios_versions(app, states: ACTIVE_API_VERSION_STATES),
    )
    active_submissions = client.review_submissions(app, states: STATUS_SUBMISSION_STATES)
    recent_builds = client.recent_ios_builds(app, limit: recent_build_limit)

    lines = ["=== iOS App Store Review Status (#{app_identifier}) ==="]

    lines << "Live App Store version:"
    if live
      lines << format_version_line(live)
    else
      lines << "  (none)"
    end

    lines << "Active / pending App Store versions:"
    if active_versions.empty?
      lines << "  (none)"
    else
      active_versions.each { |v| lines << format_version_line(v) }
    end

    lines << "Active review submissions:"
    if active_submissions.empty?
      lines << "  (none)"
    else
      active_submissions.each do |s|
        assoc = s.respond_to?(:app_store_version_for_review) ? s.app_store_version_for_review : nil
        submitted = s.respond_to?(:submitted_date) && s.submitted_date ? s.submitted_date : "none"
        lines << "  id=#{s.id} | version=#{assoc&.version_string || 'unknown'} | state=#{s.state} | submitted_date=#{submitted}"
      end
    end

    lines << "Recent iOS TestFlight builds (top #{recent_build_limit}):"
    if recent_builds.empty?
      lines << "  (none)"
    else
      recent_builds.each_with_index do |b, idx|
        ver = b.pre_release_version&.version || "unknown"
        lines << "  #{idx + 1}. version=#{ver} | build=#{b.version} | processing_state=#{b.processing_state || 'unknown'} | uploaded_date=#{b.uploaded_date || 'unknown'}"
      end
    end

    report = lines.join("\n")
    ui.message(report)

    {
      live_version: live,
      active_versions: active_versions,
      active_submissions: active_submissions,
      recent_builds: recent_builds,
      report: report,
    }
  end

  def format_version_line(version)
    state = version_state(version) || "unknown"
    build_number = version.respond_to?(:build) ? version.build&.version : nil
    "  version=#{version.version_string} | state=#{state} | build=#{build_number || 'none'}"
  end

  def classify_nightly_beta_build(build)
    external_state =
      build.respond_to?(:build_beta_detail) ? build.build_beta_detail&.external_build_state.to_s : ""
    review_state =
      if build.respond_to?(:beta_app_review_submission)
        build.beta_app_review_submission&.beta_review_state.to_s
      else
        ""
      end
    expired = (build.respond_to?(:expired) && build.expired == true) || external_state == "EXPIRED"

    return { state: :expired, external_state: external_state, review_state: review_state } if expired

    if review_state == "REJECTED" || external_state == "BETA_REJECTED"
      return { state: :rejected, external_state: external_state, review_state: review_state }
    end

    if review_state == "IN_REVIEW" || external_state == "IN_BETA_REVIEW"
      return { state: :in_review, external_state: external_state, review_state: review_state }
    end

    if review_state == "WAITING_FOR_REVIEW" || external_state == "WAITING_FOR_BETA_REVIEW"
      return { state: :waiting_for_review, external_state: external_state, review_state: review_state }
    end

    if NIGHTLY_AVAILABLE_EXTERNAL_STATES.include?(external_state) || review_state == "APPROVED"
      return { state: :available, external_state: external_state, review_state: review_state }
    end

    { state: :processing, external_state: external_state, review_state: review_state }
  end

  def write_nightly_json_output(result, output_path:, ui:)
    json = JSON.generate(result)
    path = normalize_optional_string(output_path)
    File.write(path, "#{json}\n") if path
    ui.message("NIGHTLY_IOS_RESULT=#{json}")
    result
  end

  def check_nightly_review(
    client:,
    app:,
    ui:,
    replace_pending_review: false,
    target_build_number: nil,
    output_path: nil
  )
    target_build = normalize_optional_string(target_build_number)
    builds = client.find_nightly_builds(app, version: NIGHTLY_APP_VERSION)
    approved_builds = []
    pending_builds = []
    expired_builds = []
    rejected_builds = []
    existing_expired_builds = []
    invalid_builds = []
    existing_target_build = nil

    builds.each do |build|
      build_number = build.version.to_s
      classified = classify_nightly_beta_build(build)
      processing_state = build.respond_to?(:processing_state) ? build.processing_state.to_s : ""

      if target_build && build_number == target_build
        existing_target_build = {
          build: build,
          classified: classified,
          processing_state: processing_state,
        }
      end

      case classified[:state]
      when :available
        approved_builds << build_number
      when :waiting_for_review
        if replace_pending_review
          ui.message("Expiring stuck WAITING_FOR_REVIEW Nightly build #{NIGHTLY_APP_VERSION} (#{build_number})...")
          client.expire_build(build)
          expired_builds << build_number
        else
          pending_builds << { build_number: build_number, state: "WAITING_FOR_REVIEW" }
        end
      when :in_review
        pending_builds << { build_number: build_number, state: "IN_REVIEW" }
      when :rejected
        rejected_builds << build_number
      when :expired
        existing_expired_builds << build_number
      else
        invalid_builds << build_number if %w[INVALID FAILED].include?(processing_state)
      end
    end

    if target_build && rejected_builds.include?(target_build)
      ui.user_error!(
        "Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) already exists on App Store Connect in rejected state; " \
        "Apple rejects duplicate build numbers (ITMS-90189). Plan a new Nightly build instead.",
      )
    end

    if target_build && (existing_expired_builds.include?(target_build) || expired_builds.include?(target_build))
      ui.user_error!(
        "Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) already exists on App Store Connect in expired state; " \
        "Apple rejects duplicate build numbers (ITMS-90189). Plan a new Nightly build instead.",
      )
    end

    if target_build && invalid_builds.include?(target_build)
      failed_state = existing_target_build[:processing_state]
      ui.user_error!(
        "Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) already exists on App Store Connect in #{failed_state} processing state; " \
        "Apple rejects duplicate build numbers (ITMS-90189). Plan a new Nightly build instead.",
      )
    end

    terminal_builds = (rejected_builds + existing_expired_builds + expired_builds + invalid_builds).uniq
    review_in_flight = !pending_builds.empty?
    if target_build && approved_builds.include?(target_build)
      ui.message("Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) is already approved on TestFlight; skipping duplicate build.")
      result = {
        status: "available",
        app_version: NIGHTLY_APP_VERSION,
        build_number: target_build,
        should_build: false,
        should_distribute_existing: false,
        review_in_flight: review_in_flight,
        approved_builds: approved_builds,
        terminal_builds: terminal_builds,
        pending_builds: pending_builds,
        expired_builds: expired_builds,
      }
      return write_nightly_json_output(result, output_path: output_path, ui: ui)
    end

    if target_build && pending_builds.any? { |b| b[:build_number] == target_build }
      ui.message("Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) is already awaiting Beta App Review; skipping duplicate build.")
      result = {
        status: "pending_review",
        app_version: NIGHTLY_APP_VERSION,
        build_number: target_build,
        should_build: false,
        should_distribute_existing: false,
        review_in_flight: true,
        approved_builds: approved_builds,
        terminal_builds: terminal_builds,
        pending_builds: pending_builds,
        expired_builds: expired_builds,
      }
      return write_nightly_json_output(result, output_path: output_path, ui: ui)
    end

    if target_build && existing_target_build && existing_target_build[:classified][:state] == :processing
      if review_in_flight
        ui.message(
          "Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) already exists on App Store Connect, " \
          "but another build is awaiting Beta App Review; skipping distribution.",
        )
        result = {
          status: "skipped_pending_review",
          app_version: NIGHTLY_APP_VERSION,
          build_number: target_build,
          should_build: false,
          should_distribute_existing: false,
          review_in_flight: true,
          approved_builds: approved_builds,
          terminal_builds: terminal_builds,
          pending_builds: pending_builds,
          expired_builds: expired_builds,
        }
        return write_nightly_json_output(result, output_path: output_path, ui: ui)
      end

      state_label = existing_target_build[:processing_state].empty? ? "unknown" : existing_target_build[:processing_state]
      ui.message(
        "Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) already exists on App Store Connect " \
        "(processing_state=#{state_label}); skipping rebuild and distributing existing build.",
      )
      result = {
        status: "ready_to_distribute",
        app_version: NIGHTLY_APP_VERSION,
        build_number: target_build,
        processing_state: existing_target_build[:processing_state],
        should_build: false,
        should_distribute_existing: true,
        review_in_flight: false,
        approved_builds: approved_builds,
        terminal_builds: terminal_builds,
        pending_builds: pending_builds,
        expired_builds: expired_builds,
      }
      return write_nightly_json_output(result, output_path: output_path, ui: ui)
    end

    should_build = !review_in_flight
    status = review_in_flight ? "skipped_pending_review" : "ready"

    result = {
      status: status,
      app_version: NIGHTLY_APP_VERSION,
      should_build: should_build,
      should_distribute_existing: false,
      review_in_flight: review_in_flight,
      approved_builds: approved_builds,
      terminal_builds: terminal_builds,
      pending_builds: pending_builds,
      expired_builds: expired_builds,
    }
    write_nightly_json_output(result, output_path: output_path, ui: ui)
  end

  def distribute_existing_nightly_build(
    client:,
    app:,
    ui:,
    build_number:,
    pilot_runner:,
    changelog: nil,
    groups: NIGHTLY_EXTERNAL_GROUPS,
    timeout_seconds: DEFAULT_NIGHTLY_PROCESSING_TIMEOUT_SECONDS,
    poll_interval: DEFAULT_BUILD_POLL_INTERVAL,
    sleep_fn: Kernel.method(:sleep),
    clock: Time.method(:now)
  )
    target_build = normalize_optional_string(build_number)
    ui.user_error!("APP_BUILD_VERSION is required to distribute an existing Nightly TestFlight build.") if target_build.nil?
    target_changelog = normalize_optional_string(changelog)

    deadline = clock.call + timeout_seconds
    loop do
      builds = client.find_nightly_builds(app, version: NIGHTLY_APP_VERSION)
      build = builds.find { |b| b.version.to_s == target_build }

      if build.nil?
        if clock.call >= deadline
          ui.user_error!("Timed out waiting for Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) to appear on App Store Connect.")
        end
        ui.message("Waiting for Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) to appear on App Store Connect...")
        sleep_fn.call(poll_interval)
        next
      end

      classified = classify_nightly_beta_build(build)
      case classified[:state]
      when :available
        ui.message("Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) is already available on TestFlight; skipping duplicate distribution.")
        return { status: :already_available, app_version: NIGHTLY_APP_VERSION, build_number: target_build }
      when :waiting_for_review, :in_review
        ui.message("Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) is already awaiting Beta App Review; skipping duplicate submission.")
        return { status: :already_pending_review, app_version: NIGHTLY_APP_VERSION, build_number: target_build }
      when :rejected
        ui.user_error!(
          "Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) was rejected by Beta App Review " \
          "(external_build_state=#{classified[:external_state]}, beta_review_state=#{classified[:review_state]}).",
        )
      when :expired
        ui.user_error!("Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) is expired.")
      end

      processing_state = build.respond_to?(:processing_state) ? build.processing_state.to_s : ""
      if %w[INVALID FAILED].include?(processing_state)
        ui.user_error!(
          "Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) failed App Store Connect processing (state: #{processing_state}).",
        )
      end

      if processing_state == "VALID" && classified[:external_state] != "PROCESSING"
        concurrent_review = builds.find do |other|
          other.version.to_s != target_build &&
            %i[waiting_for_review in_review].include?(classify_nightly_beta_build(other)[:state])
        end
        if concurrent_review
          ui.user_error!(
            "Cannot submit Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) because another Nightly iOS build " \
            "(#{concurrent_review.version}) is already in Beta App Review.",
          )
        end

        remaining_timeout = [(deadline - clock.call).ceil, 60].max.to_i
        ui.message(
          "Distributing existing Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) to #{groups.join(', ')} and submitting for Beta App Review...",
        )
        pilot_runner.call(
          app_version: NIGHTLY_APP_VERSION,
          build_number: target_build,
          groups: groups,
          changelog: target_changelog,
          wait_processing_timeout_duration: remaining_timeout,
        )
        return {
          status: :distributed,
          app_version: NIGHTLY_APP_VERSION,
          build_number: target_build,
          groups: groups,
          changelog: target_changelog,
        }
      end

      if clock.call >= deadline
        ui.user_error!(
          "Timed out waiting for Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) to finish App Store Connect processing " \
          "(processing_state=#{processing_state}, external_build_state=#{classified[:external_state]}).",
        )
      end

      ui.message(
        "Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) is still processing " \
        "(processing_state=#{processing_state.empty? ? 'unknown' : processing_state}, external_build_state=#{classified[:external_state]}); waiting...",
      )
      sleep_fn.call(poll_interval)
    end
  end

  def verify_nightly_beta_state(
    client:,
    app:,
    ui:,
    build_number:,
    output_path: nil,
    timeout_seconds: DEFAULT_NIGHTLY_VERIFY_TIMEOUT_SECONDS,
    poll_interval: DEFAULT_NIGHTLY_VERIFY_POLL_INTERVAL,
    sleep_fn: Kernel.method(:sleep),
    clock: Time.method(:now)
  )
    target_build = normalize_optional_string(build_number)
    ui.user_error!("APP_BUILD_VERSION is required to verify Nightly TestFlight state.") if target_build.nil?

    deadline = clock.call + timeout_seconds
    loop do
      builds = client.find_nightly_builds(app, version: NIGHTLY_APP_VERSION)
      approved_builds = builds.each_with_object([]) do |b, acc|
        acc << b.version.to_s if classify_nightly_beta_build(b)[:state] == :available
      end
      build = builds.find { |b| b.version.to_s == target_build }

      if build.nil?
        if clock.call >= deadline
          ui.user_error!("Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) was not found on App Store Connect.")
        end
        ui.message("Waiting for Nightly build #{NIGHTLY_APP_VERSION} (#{target_build}) to appear...")
        sleep_fn.call(poll_interval)
        next
      end

      classified = classify_nightly_beta_build(build)
      case classified[:state]
      when :available
        result = {
          status: "available",
          app_version: NIGHTLY_APP_VERSION,
          build_number: target_build,
          external_build_state: classified[:external_state],
          beta_review_state: classified[:review_state],
          approved_builds: approved_builds,
        }
        return write_nightly_json_output(result, output_path: output_path, ui: ui)
      when :waiting_for_review, :in_review
        result = {
          status: "pending_review",
          app_version: NIGHTLY_APP_VERSION,
          build_number: target_build,
          external_build_state: classified[:external_state],
          beta_review_state: classified[:review_state],
          approved_builds: approved_builds,
        }
        return write_nightly_json_output(result, output_path: output_path, ui: ui)
      when :rejected
        ui.user_error!(
          "Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) was rejected by Beta App Review " \
          "(external_build_state=#{classified[:external_state]}, beta_review_state=#{classified[:review_state]}).",
        )
      when :expired
        ui.user_error!("Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) is expired.")
      else
        if clock.call >= deadline
          ui.user_error!(
            "Timed out waiting for Nightly iOS build #{NIGHTLY_APP_VERSION} (#{target_build}) to enter TestFlight " \
            "(external_build_state=#{classified[:external_state]}, beta_review_state=#{classified[:review_state]}).",
          )
        end
        ui.message("Nightly build #{target_build} state is still settling (#{classified[:external_state]}); waiting...")
        sleep_fn.call(poll_interval)
      end
    end
  end
end
