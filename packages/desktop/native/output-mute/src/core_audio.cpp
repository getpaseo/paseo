#include "core_audio.h"

#include <Block.h>

#include <cstddef>
#include <utility>

namespace paseo {
namespace {

constexpr int kReadAttempts = 3;

AudioObjectPropertyAddress outputProperty(
    AudioObjectPropertySelector selector,
    AudioObjectPropertyElement element = kAudioObjectPropertyElementMain) {
  return {selector, kAudioObjectPropertyScopeOutput, element};
}

AudioObjectPropertyAddress globalProperty(AudioObjectPropertySelector selector) {
  return {selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
}

template <typename Value>
std::optional<Value> get(AudioObjectID object, const AudioObjectPropertyAddress& address) {
  Value value{};
  UInt32 size = sizeof(value);
  if (AudioObjectGetPropertyData(object, &address, 0, nullptr, &size, &value) != noErr) {
    return std::nullopt;
  }
  return value;
}

bool isBluetooth(DeviceId device) {
  const auto transport = get<UInt32>(device, globalProperty(kAudioDevicePropertyTransportType));
  return transport == kAudioDeviceTransportTypeBluetooth ||
         transport == kAudioDeviceTransportTypeBluetoothLE;
}

std::optional<unsigned> outputChannels(DeviceId device) {
  const auto address = outputProperty(kAudioDevicePropertyStreamConfiguration);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(device, &address, 0, nullptr, &size) != noErr) {
    return std::nullopt;
  }
  if (size < sizeof(AudioBufferList)) return 0;
  std::vector<std::max_align_t> storage(size / sizeof(std::max_align_t) + 1);
  auto* buffers = reinterpret_cast<AudioBufferList*>(storage.data());
  if (AudioObjectGetPropertyData(device, &address, 0, nullptr, &size, buffers) != noErr) {
    return std::nullopt;
  }
  unsigned channels = 0;
  for (UInt32 i = 0; i < buffers->mNumberBuffers; ++i) {
    channels += buffers->mBuffers[i].mNumberChannels;
  }
  return channels;
}

// Only Bluetooth keeps a mute per profile. Any other device has one mute whatever its sample
// rate, so a rate change there must not look like a different output.
std::optional<std::string> profileOf(DeviceId device) {
  const std::string id = std::to_string(device);
  if (!isBluetooth(device)) return id;
  const auto rate = get<Float64>(device, globalProperty(kAudioDevicePropertyNominalSampleRate));
  const auto channels = outputChannels(device);
  if (!rate || !channels) return std::nullopt;
  return id + "@" + std::to_string(static_cast<long>(*rate)) + "/" + std::to_string(*channels);
}

// Most devices mute as a whole. Some interfaces only mute their channels one by one.
std::vector<AudioObjectPropertyAddress> muteControls(DeviceId device) {
  const auto isSettable = [device](const AudioObjectPropertyAddress& address) {
    Boolean settable = false;
    return AudioObjectHasProperty(device, &address) &&
           AudioObjectIsPropertySettable(device, &address, &settable) == noErr && settable;
  };
  const auto whole = outputProperty(kAudioDevicePropertyMute);
  if (isSettable(whole)) return {whole};
  std::vector<AudioObjectPropertyAddress> controls;
  for (const AudioObjectPropertyElement channel : {1U, 2U}) {
    const auto address = outputProperty(kAudioDevicePropertyMute, channel);
    if (isSettable(address)) controls.push_back(address);
  }
  return controls;
}

std::optional<bool> readMuted(DeviceId device) {
  const auto controls = muteControls(device);
  if (controls.empty()) return std::nullopt;
  for (const auto& control : controls) {
    const auto muted = get<UInt32>(device, control);
    if (!muted) return std::nullopt;
    if (*muted == 0) return false;
  }
  return true;
}

std::vector<AudioObjectPropertyAddress> observedProperties(DeviceId device) {
  if (device == kAudioObjectSystemObject) {
    return {globalProperty(kAudioHardwarePropertyDefaultOutputDevice)};
  }
  return {
      globalProperty(kAudioDevicePropertyNominalSampleRate),
      outputProperty(kAudioDevicePropertyStreamConfiguration),
      outputProperty(kAudioDevicePropertyMute, kAudioObjectPropertyElementWildcard),
  };
}

}  // namespace

CoreAudioOutputs::CoreAudioOutputs(std::function<void()> onChange) {
  listener_ = Block_copy(^(UInt32, const AudioObjectPropertyAddress*) {
    onChange();
  });
}

CoreAudioOutputs::~CoreAudioOutputs() {
  stopObserving();
  Block_release(listener_);
}

std::optional<OutputState> CoreAudioOutputs::readDefault() {
  const auto device = get<AudioObjectID>(
      kAudioObjectSystemObject, globalProperty(kAudioHardwarePropertyDefaultOutputDevice));
  if (!device || *device == kAudioObjectUnknown) return std::nullopt;
  return read(*device);
}

std::optional<OutputState> CoreAudioOutputs::read(DeviceId device) {
  auto profile = profileOf(device);
  for (int attempt = 0; attempt < kReadAttempts && profile; ++attempt) {
    const auto muted = readMuted(device);
    auto profileAfter = profileOf(device);
    if (profile == profileAfter) return OutputState{device, *profile, muted};
    profile = std::move(profileAfter);
  }
  return std::nullopt;
}

bool CoreAudioOutputs::setMuted(DeviceId device, bool muted) {
  const auto controls = muteControls(device);
  const UInt32 value = muted ? 1 : 0;
  bool written = !controls.empty();
  for (const auto& control : controls) {
    written = AudioObjectSetPropertyData(device, &control, 0, nullptr, sizeof(value), &value) ==
                  noErr &&
              written;
  }
  return written;
}

void CoreAudioOutputs::observe(const std::set<DeviceId>& devices) {
  std::set<DeviceId> wanted = devices;
  wanted.insert(kAudioObjectSystemObject);
  const std::set<DeviceId> previous = std::exchange(observed_, wanted);
  for (const DeviceId device : previous) {
    if (wanted.count(device) == 0) stopListening(device);
  }
  for (const DeviceId device : wanted) {
    if (previous.count(device) == 0) listen(device);
  }
}

void CoreAudioOutputs::stopObserving() {
  for (const DeviceId device : std::exchange(observed_, {})) stopListening(device);
}

void CoreAudioOutputs::listen(DeviceId device) {
  for (const auto& address : observedProperties(device)) {
    AudioObjectAddPropertyListenerBlock(device, &address, dispatch_get_main_queue(), listener_);
  }
}

void CoreAudioOutputs::stopListening(DeviceId device) {
  for (const auto& address : observedProperties(device)) {
    AudioObjectRemovePropertyListenerBlock(device, &address, dispatch_get_main_queue(), listener_);
  }
}

MainQueueScheduler::MainQueueScheduler(std::function<void()> afterTask)
    : afterTask_(std::move(afterTask)) {}

Scheduler::Token MainQueueScheduler::after(int milliseconds, std::function<void()> task) {
  const Token token = nextToken_++;
  tasks_.emplace(token, std::move(task));
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, milliseconds * NSEC_PER_MSEC),
                 dispatch_get_main_queue(), ^{
                   const auto scheduled = tasks_.find(token);
                   if (scheduled == tasks_.end()) return;
                   const auto run = std::move(scheduled->second);
                   tasks_.erase(scheduled);
                   run();
                   afterTask_();
                 });
  return token;
}

void MainQueueScheduler::cancel(Token token) { tasks_.erase(token); }

}  // namespace paseo
