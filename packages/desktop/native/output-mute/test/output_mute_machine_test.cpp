#include "../src/output_mute_machine.h"

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <utility>

using namespace paseo;

namespace {

class VirtualClock final : public Scheduler {
 public:
  Token after(int milliseconds, std::function<void()> task) override {
    tasks_.emplace(nextToken_, Task{now_ + milliseconds, std::move(task)});
    return nextToken_++;
  }
  void cancel(Token token) override { tasks_.erase(token); }

  void advance(int milliseconds) {
    const long until = now_ + milliseconds;
    while (true) {
      auto next = tasks_.end();
      for (auto it = tasks_.begin(); it != tasks_.end(); ++it) {
        if (it->second.due <= until && (next == tasks_.end() || it->second.due < next->second.due)) {
          next = it;
        }
      }
      if (next == tasks_.end()) break;
      now_ = next->second.due;
      auto run = std::move(next->second.run);
      tasks_.erase(next);
      run();
    }
    now_ = until;
  }

 private:
  struct Task {
    long due;
    std::function<void()> run;
  };
  long now_ = 0;
  Token nextToken_ = 1;
  std::map<Token, Task> tasks_;
};

constexpr DeviceId kHeadset = 73;
constexpr DeviceId kSpeakers = 70;
// Stands for the default output setting, which is watched apart from the devices.
constexpr DeviceId kSystem = 1;
const std::string kMusic = "73@48000/2";
const std::string kCall = "73@16000/1";

// A Bluetooth headset as macOS exposes it: one device ID, a separate mute per profile, a switch
// to the call profile shortly after the microphone opens and back 2 s after it closes.
class FakeMac final : public AudioOutputs {
 public:
  explicit FakeMac(VirtualClock& clock) : clock_(clock) {}

  bool musicMuted = false;
  bool callMuted = false;
  bool speakersMuted = false;
  bool speakersHaveMute = true;
  bool writesFail = false;
  // How long the device keeps reporting the old sample rate after its mute has switched.
  int staleFormatMilliseconds = 0;
  DeviceId defaultDevice = kHeadset;
  bool headsetConnected = true;
  int musicWrites = 0;
  std::function<void()> onChange;
  std::function<void()> beforeWrite;

  void openMicrophone(int switchAfter = 15) { switchTo(true, switchAfter); }
  void closeMicrophone() { switchTo(false, 2000); }
  bool inCall() const { return call_; }
  bool audible() const { return !(call_ ? callMuted : musicMuted); }
  bool observing() const { return !observed_.empty(); }

  void userSetsMute(bool muted) {
    write(defaultDevice, muted);
    changed(defaultDevice);
  }
  void selectOutput(DeviceId device) {
    defaultDevice = device;
    changed(kSystem);
  }
  void switchNow(bool call) {
    call_ = call;
    if (staleFormatMilliseconds == 0) reportedCall_ = call;
    changed(kHeadset);
    if (staleFormatMilliseconds == 0) return;
    clock_.after(staleFormatMilliseconds, [this, call] {
      reportedCall_ = call;
      changed(kHeadset);
    });
  }

  std::optional<OutputState> readDefault() override { return read(defaultDevice); }
  std::optional<OutputState> read(DeviceId device) override {
    if (device == kSpeakers) {
      return OutputState{kSpeakers, "70",
                         speakersHaveMute ? std::optional<bool>(speakersMuted) : std::nullopt};
    }
    if (!headsetConnected) return std::nullopt;
    return OutputState{kHeadset, reportedCall_ ? kCall : kMusic, call_ ? callMuted : musicMuted};
  }
  bool setMuted(DeviceId device, bool muted) override {
    if (beforeWrite) std::exchange(beforeWrite, nullptr)();
    if (writesFail) return false;
    write(device, muted);
    changed(device);
    return true;
  }
  void observe(const std::set<DeviceId>& devices) override {
    observed_ = devices;
    observed_.insert(kSystem);
  }
  void stopObserving() override { observed_.clear(); }

 private:
  void switchTo(bool call, int milliseconds) {
    if (pendingSwitch_) clock_.cancel(*pendingSwitch_);
    pendingSwitch_ = clock_.after(milliseconds, [this, call] {
      if (call_ != call) switchNow(call);
    });
  }
  void write(DeviceId device, bool muted) {
    if (device == kSpeakers) {
      speakersMuted = muted;
    } else if (call_) {
      callMuted = muted;
    } else {
      musicMuted = muted;
      musicWrites += 1;
    }
  }
  void changed(DeviceId object) {
    clock_.after(0, [this, object] {
      if (observed_.count(object) != 0 && onChange) onChange();
    });
  }

  VirtualClock& clock_;
  bool call_ = false;
  bool reportedCall_ = false;
  std::set<DeviceId> observed_;
  std::optional<Scheduler::Token> pendingSwitch_;
};

struct Fixture {
  VirtualClock clock;
  FakeMac mac{clock};
  std::vector<std::string> actions;
  std::vector<std::string> lastOwned;
  OutputMuteMachine machine{mac, clock, [this](const Transition& transition) {
                              actions.push_back(transition.action);
                              lastOwned = transition.ownedProfiles;
                            }};
  Fixture() {
    mac.onChange = [this] { machine.onOutputsChanged(); };
  }
  int count(const std::string& action) const {
    return static_cast<int>(std::count(actions.begin(), actions.end(), action));
  }
};

int failures = 0;

void expect(bool condition, const char* text, int line) {
  if (condition) return;
  failures += 1;
  std::printf("    line %d: expected %s\n", line, text);
}
#define EXPECT(condition) expect((condition), #condition, __LINE__)

// What shipped before: mute if audible, and unmute the device later if that write happened.
void muteAndUnmuteByDeviceInverts() {
  VirtualClock clock;
  FakeMac mac(clock);
  const bool weMuted = !*mac.readDefault()->muted && mac.setMuted(kHeadset, true);
  mac.openMicrophone();
  clock.advance(1000);
  EXPECT(mac.audible());  // Music plays through the dictation.
  mac.closeMicrophone();
  if (weMuted) mac.setMuted(kHeadset, false);
  clock.advance(5000);
  EXPECT(!mac.audible());  // And the headset is left silent.
  EXPECT(*mac.readDefault()->muted);
}

void healsBothProfilesWhenTheSwitchFollowsTheMute() {
  for (const int stale : {0, 200}) {
    Fixture f;
    f.mac.staleFormatMilliseconds = stale;
    f.machine.setDesiredMuted(true);
    f.mac.openMicrophone();
    f.clock.advance(1000);
    EXPECT(f.mac.inCall() && !f.mac.audible());
    EXPECT(f.lastOwned == (std::vector<std::string>{kCall, kMusic}));

    f.machine.setDesiredMuted(false);
    EXPECT(f.mac.audible());
    f.mac.closeMicrophone();
    f.clock.advance(2000 + stale);
    EXPECT(!f.mac.inCall() && f.mac.audible());
    f.clock.advance(10'000);
    EXPECT(!f.mac.musicMuted && !f.mac.callMuted);
    EXPECT(f.machine.isIdle() && !f.mac.observing());
    EXPECT(f.count("respect-external-unmute") == 0 && f.count("abandon") == 0);
  }
}

void neverTouchesTheMusicProfileOnceCaptureIsLive() {
  Fixture f;
  f.mac.openMicrophone();
  f.clock.advance(100);
  f.machine.setDesiredMuted(true);
  f.clock.advance(5000);
  EXPECT(!f.mac.audible());
  f.machine.setDesiredMuted(false);
  f.mac.closeMicrophone();
  EXPECT(f.mac.audible());
  f.clock.advance(12'000);
  EXPECT(f.mac.musicWrites == 0 && f.mac.audible() && !f.mac.callMuted);
  EXPECT(f.machine.isIdle());
}

void healsASwitchThatLandsDuringAWrite() {
  Fixture f;
  f.mac.beforeWrite = [&f] { f.mac.switchNow(true); };
  f.machine.setDesiredMuted(true);
  f.clock.advance(1000);
  EXPECT(!f.mac.audible());

  f.mac.beforeWrite = [&f] { f.mac.switchNow(false); };
  f.machine.setDesiredMuted(false);
  f.clock.advance(1000);
  EXPECT(f.mac.audible());
  f.mac.switchNow(true);
  f.clock.advance(100);
  EXPECT(f.mac.audible());
  f.clock.advance(12'000);
  EXPECT(!f.mac.musicMuted && !f.mac.callMuted && f.machine.isIdle());
}

void neverMutesAgainAfterTheUserUnmutes() {
  Fixture f;
  f.mac.openMicrophone();
  f.clock.advance(100);
  f.machine.setDesiredMuted(true);
  f.clock.advance(1000);
  f.mac.userSetsMute(false);
  f.clock.advance(1000);
  EXPECT(f.count("respect-external-unmute") == 1);
  f.mac.switchNow(false);
  f.clock.advance(1000);
  EXPECT(!f.mac.audible());  // A different profile, not yet dealt with.
  f.mac.switchNow(true);
  f.clock.advance(1000);
  EXPECT(f.mac.audible());

  // A mute the user then sets is theirs to keep.
  f.mac.userSetsMute(true);
  f.clock.advance(1000);
  f.machine.setDesiredMuted(false);
  f.clock.advance(1000);
  EXPECT(f.mac.callMuted);
}

void leavesAnOutputTheUserHadMuted() {
  Fixture f;
  f.mac.defaultDevice = kSpeakers;
  f.mac.speakersMuted = true;
  f.machine.setDesiredMuted(true);
  f.clock.advance(1000);
  f.machine.setDesiredMuted(false);
  f.clock.advance(1000);
  EXPECT(f.mac.speakersMuted && f.machine.isIdle());
  EXPECT(f.actions == std::vector<std::string>{"respect-existing-mute"});
}

void leavesACallProfileTheUserHadMuted() {
  Fixture f;
  f.mac.callMuted = true;
  f.machine.setDesiredMuted(true);
  f.mac.openMicrophone();
  f.clock.advance(1200);
  f.machine.setDesiredMuted(false);
  f.mac.closeMicrophone();
  f.clock.advance(12'000);
  EXPECT(f.mac.callMuted && !f.mac.musicMuted && f.machine.isIdle());
}

void leavesAMuteTheUserSetsRightAfterRelease() {
  for (const DeviceId device : {kSpeakers, kHeadset}) {
    Fixture f;
    f.mac.defaultDevice = device;
    f.machine.setDesiredMuted(true);
    f.clock.advance(2000);
    f.machine.setDesiredMuted(false);
    EXPECT(f.machine.isIdle());
    f.clock.advance(250);
    f.mac.userSetsMute(true);
    f.clock.advance(12'000);
    EXPECT(*f.mac.readDefault()->muted);
  }
}

void keepsOwnershipWhenDictationRestartsBeforeTheHeadsetSettles() {
  Fixture f;
  f.machine.setDesiredMuted(true);
  f.mac.openMicrophone();
  f.clock.advance(1000);
  f.machine.setDesiredMuted(false);
  f.mac.closeMicrophone();
  f.clock.advance(1500);
  f.mac.openMicrophone();
  f.machine.setDesiredMuted(true);
  f.clock.advance(15'000);
  EXPECT(f.mac.inCall() && !f.mac.audible());
  f.machine.setDesiredMuted(false);
  f.mac.closeMicrophone();
  f.clock.advance(12'000);
  EXPECT(!f.mac.musicMuted && !f.mac.callMuted && f.machine.isIdle());
}

void stopsWaitingForAProfileThatNeverReturns() {
  Fixture f;
  f.machine.setDesiredMuted(true);
  f.mac.openMicrophone();
  f.clock.advance(1000);
  f.machine.setDesiredMuted(false);
  f.clock.advance(9000);
  EXPECT(!f.machine.isIdle() && f.mac.observing());
  f.clock.advance(1000);
  EXPECT(f.machine.isIdle() && !f.mac.observing());
  EXPECT(f.count("abandon") == 1);
}

void followsTheDefaultOutputToAnotherDevice() {
  Fixture f;
  f.mac.defaultDevice = kSpeakers;
  f.machine.setDesiredMuted(true);
  EXPECT(f.mac.speakersMuted);
  f.mac.selectOutput(kHeadset);
  f.clock.advance(1000);
  EXPECT(!f.mac.audible());
  f.machine.setDesiredMuted(false);
  EXPECT(!f.mac.speakersMuted && f.mac.audible());
  f.clock.advance(1000);
  EXPECT(f.machine.isIdle());
}

void toleratesOutputsThatCannotBeMuted() {
  Fixture withoutControl;
  withoutControl.mac.defaultDevice = kSpeakers;
  withoutControl.mac.speakersHaveMute = false;
  withoutControl.machine.setDesiredMuted(true);
  withoutControl.machine.setDesiredMuted(false);
  EXPECT(withoutControl.actions == std::vector<std::string>{"no-mute-control"});
  EXPECT(withoutControl.machine.isIdle());

  Fixture refused;
  refused.mac.writesFail = true;
  refused.machine.setDesiredMuted(true);
  EXPECT(refused.actions == std::vector<std::string>{"mute-failed"});
  refused.machine.setDesiredMuted(false);
  EXPECT(refused.machine.isIdle() && refused.mac.audible());

  Fixture gone;
  gone.mac.headsetConnected = false;
  gone.machine.setDesiredMuted(true);
  gone.machine.setDesiredMuted(false);
  EXPECT(gone.machine.isIdle());

  Fixture unplugged;
  unplugged.machine.setDesiredMuted(true);
  unplugged.mac.headsetConnected = false;
  unplugged.machine.setDesiredMuted(false);
  unplugged.clock.advance(10'000);
  EXPECT(unplugged.machine.isIdle());
}

void retriesAnUnmuteThatFails() {
  Fixture f;
  f.machine.setDesiredMuted(true);
  f.mac.writesFail = true;
  f.machine.setDesiredMuted(false);
  EXPECT(f.count("unmute-failed") == 1);
  f.mac.writesFail = false;
  f.clock.advance(1000);
  EXPECT(f.mac.audible());
}

}  // namespace

int main() {
  const std::vector<std::pair<const char*, void (*)()>> tests = {
#define TEST(name) {#name, name}
      TEST(muteAndUnmuteByDeviceInverts),
      TEST(healsBothProfilesWhenTheSwitchFollowsTheMute),
      TEST(neverTouchesTheMusicProfileOnceCaptureIsLive),
      TEST(healsASwitchThatLandsDuringAWrite),
      TEST(neverMutesAgainAfterTheUserUnmutes),
      TEST(leavesAnOutputTheUserHadMuted),
      TEST(leavesACallProfileTheUserHadMuted),
      TEST(leavesAMuteTheUserSetsRightAfterRelease),
      TEST(keepsOwnershipWhenDictationRestartsBeforeTheHeadsetSettles),
      TEST(stopsWaitingForAProfileThatNeverReturns),
      TEST(followsTheDefaultOutputToAnotherDevice),
      TEST(toleratesOutputsThatCannotBeMuted),
      TEST(retriesAnUnmuteThatFails),
  };
  int failedTests = 0;
  for (const auto& [name, run] : tests) {
    failures = 0;
    run();
    std::printf("%s %s\n", failures == 0 ? "ok" : "FAILED", name);
    if (failures != 0) failedTests += 1;
  }
  return failedTests == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
