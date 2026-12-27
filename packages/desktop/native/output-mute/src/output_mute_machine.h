#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace paseo {

using DeviceId = std::uint32_t;

struct OutputState {
  DeviceId device;
  // macOS keeps a separate mute for each Bluetooth profile behind one device ID. The profile is
  // what identifies a mute; the device is only how to reach the profile that is active now.
  std::string profile;
  // Empty when the device has no mute control.
  std::optional<bool> muted;
};

class AudioOutputs {
 public:
  virtual ~AudioOutputs() = default;
  virtual std::optional<OutputState> readDefault() = 0;
  virtual std::optional<OutputState> read(DeviceId device) = 0;
  // Writes to whichever profile is active when the write lands.
  virtual bool setMuted(DeviceId device, bool muted) = 0;
  // Reports changes to the default output and to these devices, replacing any earlier set.
  virtual void observe(const std::set<DeviceId>& devices) = 0;
  virtual void stopObserving() = 0;
};

class Scheduler {
 public:
  using Token = std::uint64_t;
  virtual ~Scheduler() = default;
  virtual Token after(int milliseconds, std::function<void()> task) = 0;
  virtual void cancel(Token token) = 0;
};

struct Transition {
  const char* action;
  bool desiredMuted;
  DeviceId device;
  std::string profile;
  // The mute as read before acting on it.
  std::optional<bool> observedMuted;
  std::vector<std::string> ownedProfiles;
};

// Keeps the default output muted while asked to, and afterwards unmutes exactly the profiles it
// muted. Single threaded: calls, scheduled tasks and change reports must share one queue.
class OutputMuteMachine {
 public:
  // CoreAudio publishes a profile switch one property at a time, so a reading that contradicts
  // what this machine did only counts once it has held this long.
  static constexpr int kConfirmMilliseconds = 500;
  // coreaudiod leaves the headset profile about 2 s after the microphone closes.
  static constexpr int kRestoreWindowMilliseconds = 10'000;

  OutputMuteMachine(AudioOutputs& outputs, Scheduler& scheduler,
                    std::function<void(const Transition&)> onTransition);

  void setDesiredMuted(bool desiredMuted);
  void onOutputsChanged();
  // Nothing is muted by this machine and nothing is waiting to be unmuted.
  bool isIdle() const { return !desiredMuted_ && owned_.empty(); }

 private:
  struct Ownership {
    DeviceId device;
    // Already unmuted here, and kept only until that reading is confirmed.
    bool unmuted = false;
  };
  struct Doubt {
    bool muted;
    bool held = false;
    Scheduler::Token timer;
  };

  // A write lands on whichever profile is active, which may already be the incoming one. A muted
  // profile that shows up on this device right after the write is therefore this machine's doing.
  struct RecentMute {
    DeviceId device;
    Scheduler::Token timer;
  };

  void reconcile();
  void muteDefault();
  void mute(const OutputState& current);
  void unmuteOwned();
  void abandonOwned();
  void cancelRestoreDeadline();
  bool hasHeld(const std::string& profile, bool muted);
  void clearDoubt(const std::string& profile);
  void clearDoubtsExcept(const std::string& profile);
  void updateObservation();
  void report(const char* action, const OutputState& state);

  AudioOutputs& outputs_;
  Scheduler& scheduler_;
  std::function<void(const Transition&)> onTransition_;
  bool desiredMuted_ = false;
  std::map<std::string, Ownership> owned_;
  // Profiles already dealt with under the current request. Each is muted at most once, so a user
  // who unmutes stays unmuted.
  std::set<std::string> handled_;
  std::map<std::string, Doubt> doubts_;
  std::optional<RecentMute> recentMute_;
  std::optional<Scheduler::Token> restoreDeadline_;
  std::optional<Scheduler::Token> retry_;
};

}  // namespace paseo
