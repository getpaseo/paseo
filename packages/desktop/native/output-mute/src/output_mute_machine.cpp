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
      owned->second.unmuted = false;
      if (handled_.insert(profile).second) report("keep-muted", *current);
    } else if (recentMute_ && recentMute_->device == current->device) {
      handled_.insert(profile);
      owned_[profile] = Ownership{current->device};
      report("keep-muted", *current);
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
  owned_[current.profile] = Ownership{current.device};
  if (recentMute_) scheduler_.cancel(recentMute_->timer);
  recentMute_ = RecentMute{current.device, scheduler_.after(kConfirmMilliseconds, [this] {
                             recentMute_.reset();
                           })};
  report("mute", current);
}

void OutputMuteMachine::unmuteOwned() {
  bool failed = false;
  for (auto it = owned_.begin(); it != owned_.end();) {
    const std::string profile = it->first;
    Ownership& ownership = it->second;
    const auto current = outputs_.read(ownership.device);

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
      const bool unmutedHere = ownership.unmuted;
      it = owned_.erase(it);
      if (!unmutedHere) report("respect-external-unmute", *current);
      continue;
    }

    clearDoubt(profile);
    outputs_.setMuted(ownership.device, false);
    const auto after = outputs_.read(ownership.device);
    if (after && after->profile == profile) {
      if (after->muted.value_or(false)) {
        failed = true;
        report("unmute-failed", *current);
      } else {
        ownership.unmuted = true;
        report("unmute", *current);
        hasHeld(profile, false);
      }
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
  for (const auto& [profile, ownership] : abandoned) {
    if (!ownership.unmuted) report("abandon", OutputState{ownership.device, profile, std::nullopt});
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
  for (const auto& [profile, ownership] : owned_) devices.insert(ownership.device);
  if (const auto current = outputs_.readDefault()) devices.insert(current->device);
  outputs_.observe(devices);
}

void OutputMuteMachine::report(const char* action, const OutputState& state) {
  Transition transition{action, desiredMuted_, state.device, state.profile, state.muted, {}};
  for (const auto& [profile, ownership] : owned_) {
    if (!ownership.unmuted) transition.ownedProfiles.push_back(profile);
  }
  onTransition_(transition);
}

}  // namespace paseo
