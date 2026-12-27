#pragma once

#include <CoreAudio/CoreAudio.h>
#include <dispatch/dispatch.h>

#include <functional>
#include <set>
#include <vector>

#include "output_mute_machine.h"

namespace paseo {

// CoreAudio outputs. Change reports arrive on the main dispatch queue.
class CoreAudioOutputs final : public AudioOutputs {
 public:
  explicit CoreAudioOutputs(std::function<void()> onChange);
  ~CoreAudioOutputs() override;
  CoreAudioOutputs(const CoreAudioOutputs&) = delete;
  CoreAudioOutputs& operator=(const CoreAudioOutputs&) = delete;

  std::optional<OutputState> readDefault() override;
  std::optional<OutputState> read(DeviceId device) override;
  bool setMuted(DeviceId device, bool muted) override;
  void observe(const std::set<DeviceId>& devices) override;
  void stopObserving() override;

 private:
  void listen(DeviceId device);
  void stopListening(DeviceId device);

  AudioObjectPropertyListenerBlock listener_;
  // Includes the system object while anything is observed.
  std::set<DeviceId> observed_;
};

// Runs tasks on the main dispatch queue, and `afterTask` after each of them.
class MainQueueScheduler final : public Scheduler {
 public:
  explicit MainQueueScheduler(std::function<void()> afterTask);

  Token after(int milliseconds, std::function<void()> task) override;
  void cancel(Token token) override;

 private:
  std::function<void()> afterTask_;
  Token nextToken_ = 1;
  std::map<Token, std::function<void()>> tasks_;
};

}  // namespace paseo
