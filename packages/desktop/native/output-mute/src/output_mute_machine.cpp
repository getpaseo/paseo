#include "output_mute_machine.h"

#include <utility>

namespace paseo {

OutputMuteMachine::OutputMuteMachine(AudioOutputs& outputs, Scheduler& scheduler,
                                     std::function<void(const Transition&)> onTransition)
    : outputs_(outputs), scheduler_(scheduler), onTransition_(std::move(onTransition)) {}

void OutputMuteMachine::setDesiredMuted(bool desiredMuted) {
  if (desiredMuted_ != desiredMuted) {
    desiredMuted_ = desiredMuted;
    handled_.clear();
    clearDoubtsExcept("");
    cancelRestoreDeadline();
    if (!desiredMuted) {
      restoreDeadline_ = scheduler_.after(kRestoreWindowMilliseconds, [this] {
        restoreDeadline_.reset();
        abandonOwned();
      });
    }
  }
  reconcile();
}

void OutputMuteMachine::onOutputsChanged() { reconcile(); }

void OutputMuteMachine::reconcile() {
  // Observe first, so a switch during the writes below is reported.
  updateObservation();
  if (desiredMuted_) {
    muteDefault();
  } else {
    unmuteOwned();
  }
  updateObservation();
}

void OutputMuteMachine::muteDefault() {
  const auto current = outputs_.readDefault();
  if (!current) return;
  const std::string& profile = current->profile;
  clearDoubtsExcept(profile);

  if (!current->muted) {
    if (handled_.insert(profile).second) report("no-mute-control", *current);
    return;
  }

  const auto owned = owned_.find(profile);
  const bool isOwned = owned != owned_.end();
  if (*current->muted) {
    if (isOwned) {
      clearDoubt(profile);
      if (handled_.insert(profile).second) report("keep-muted", *current);
    } else if (handled_.count(profile) == 0 && hasHeld(profile, true)) {
      handled_.insert(profile);
      report("respect-existing-mute", *current);
    }
    return;
  }

  if (handled_.count(profile) == 0) {
    mute(*current);
  } else if (isOwned && hasHeld(profile, false)) {
    owned_.erase(owned);
    report("respect-external-unmute", *current);
  }
}

void OutputMuteMachine::mute(const OutputState& current) {
  clearDoubt(current.profile);
  const bool written = outputs_.setMuted(current.device, true);
  const auto after = outputs_.read(current.device);
  const bool isMuted = after && after->muted.value_or(false);

  if (!written && !isMuted) {
    report("mute-failed", current);
    return;
  }
  handled_.insert(current.profile);
  owned_[current.profile] = current.device;
  if (isMuted && after->profile != current.profile) {
    // The device switched during the write, which may have landed on either profile. CoreAudio
    // cannot write to a named profile or say which one a write reached, so own both: a profile left
    // muted for good is worse than losing a mute the user had set on it.
    owned_[after->profile] = current.device;
  }
  report("mute", current);
}

void OutputMuteMachine::unmuteOwned() {
  bool failed = false;
  for (auto it = owned_.begin(); it != owned_.end();) {
    const std::string profile = it->first;
    const DeviceId device = it->second;
    const auto current = outputs_.read(device);

    if (!current || current->profile != profile || !current->muted) {
      // Another profile is active, so this one's mute is out of reach until it returns.
      clearDoubt(profile);
      ++it;
      continue;
    }

    if (!*current->muted) {
      if (!hasHeld(profile, false)) {
        ++it;
        continue;
      }
      clearDoubt(profile);
      it = owned_.erase(it);
      report("respect-external-unmute", *current);
      continue;
    }

    clearDoubt(profile);
    outputs_.setMuted(device, false);
    const auto after = outputs_.read(device);
    if (after && after->profile == profile && !after->muted.value_or(false)) {
      it = owned_.erase(it);
      report("unmute", *current);
      continue;
    }
    // Otherwise the device switched during the write, so this profile is still muted.
    if (after && after->profile == profile) {
      failed = true;
      report("unmute-failed", *current);
    }
    ++it;
  }

  if (failed && !retry_) {
    retry_ = scheduler_.after(kConfirmMilliseconds, [this] {
      retry_.reset();
      reconcile();
    });
  }
  if (owned_.empty()) cancelRestoreDeadline();
}

void OutputMuteMachine::abandonOwned() {
  const auto abandoned = std::exchange(owned_, {});
  clearDoubtsExcept("");
  for (const auto& [profile, device] : abandoned) {
    report("abandon", OutputState{device, profile, std::nullopt});
  }
  updateObservation();
}

void OutputMuteMachine::cancelRestoreDeadline() {
  if (!restoreDeadline_) return;
  scheduler_.cancel(*restoreDeadline_);
  restoreDeadline_.reset();
}

bool OutputMuteMachine::hasHeld(const std::string& profile, bool muted) {
  const auto doubt = doubts_.find(profile);
  if (doubt != doubts_.end() && doubt->second.muted == muted) return doubt->second.held;
  clearDoubt(profile);
  const auto timer = scheduler_.after(kConfirmMilliseconds, [this, profile] {
    doubts_.at(profile).held = true;
    reconcile();
  });
  doubts_[profile] = Doubt{muted, false, timer};
  return false;
}

void OutputMuteMachine::clearDoubt(const std::string& profile) {
  const auto doubt = doubts_.find(profile);
  if (doubt == doubts_.end()) return;
  if (!doubt->second.held) scheduler_.cancel(doubt->second.timer);
  doubts_.erase(doubt);
}

void OutputMuteMachine::clearDoubtsExcept(const std::string& profile) {
  for (auto it = doubts_.begin(); it != doubts_.end();) {
    const std::string doubted = it->first;
    ++it;
    if (doubted != profile) clearDoubt(doubted);
  }
}

void OutputMuteMachine::updateObservation() {
  if (isIdle()) {
    outputs_.stopObserving();
    return;
  }
  std::set<DeviceId> devices;
  for (const auto& [profile, device] : owned_) devices.insert(device);
  if (const auto current = outputs_.readDefault()) devices.insert(current->device);
  outputs_.observe(devices);
}

void OutputMuteMachine::report(const char* action, const OutputState& state) {
  Transition transition{action, desiredMuted_, state.device, state.profile, state.muted, {}};
  for (const auto& [profile, device] : owned_) transition.ownedProfiles.push_back(profile);
  onTransition_(transition);
}

}  // namespace paseo
