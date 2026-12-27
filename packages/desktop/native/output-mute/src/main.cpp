// Mutes the default output on behalf of the desktop app.
//
// stdin   set <id> muted|unmuted
// stdout  {"type":"settled","id":<id>} once that request has been applied
//         {"type":"transition",...} whenever a profile is muted, unmuted or given up
//
// Closing stdin asks for unmuted. The process then stays until every profile it muted is unmuted,
// so quitting the app, or losing it, cannot strand a headset that is still in its call profile.

#include <signal.h>
#include <unistd.h>

#include <cerrno>
#include <cstdlib>
#include <iostream>
#include <sstream>
#include <string>

#include "core_audio.h"
#include "output_mute_machine.h"

namespace {

using paseo::CoreAudioOutputs;
using paseo::MainQueueScheduler;
using paseo::OutputMuteMachine;
using paseo::Transition;

const char* json(bool value) { return value ? "true" : "false"; }

void printTransition(const Transition& transition) {
  std::ostringstream line;
  line << R"({"type":"transition","action":")" << transition.action << R"(","desiredMuted":)"
       << json(transition.desiredMuted) << R"(,"deviceId":)" << transition.device
       << R"(,"profileKey":")" << transition.profile << R"(","observedMuted":)"
       << (transition.observedMuted ? json(*transition.observedMuted) : "null")
       << R"(,"ownedProfiles":[)";
  const char* separator = "";
  for (const auto& profile : transition.ownedProfiles) {
    line << separator << '"' << profile << '"';
    separator = ",";
  }
  line << "]}\n";
  std::cout << line.str() << std::flush;
}

class Service {
 public:
  void start() {
    onRead(STDIN_FILENO);
    for (const int signal : {SIGTERM, SIGINT, SIGHUP}) onSignal(signal);
  }

 private:
  void onRead(int descriptor) {
    input_ = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, descriptor, 0,
                                    dispatch_get_main_queue());
    dispatch_source_set_event_handler(input_, ^{
      char bytes[4096];
      const ssize_t count = read(descriptor, bytes, sizeof(bytes));
      if (count < 0 && (errno == EINTR || errno == EAGAIN)) return;
      if (count <= 0) {
        finish();
        return;
      }
      pending_.append(bytes, static_cast<std::size_t>(count));
      handleLines();
    });
    dispatch_resume(input_);
  }

  void onSignal(int number) {
    signal(number, SIG_IGN);
    const auto source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL,
                                               static_cast<uintptr_t>(number), 0,
                                               dispatch_get_main_queue());
    dispatch_source_set_event_handler(source, ^{
      finish();
    });
    dispatch_resume(source);
  }

  void handleLines() {
    for (auto end = pending_.find('\n'); end != std::string::npos; end = pending_.find('\n')) {
      handle(pending_.substr(0, end));
      pending_.erase(0, end + 1);
    }
  }

  void handle(const std::string& line) {
    std::istringstream words(line);
    std::string command;
    unsigned long id = 0;
    std::string state;
    words >> command >> id >> state;
    if (words.fail() || command != "set" || (state != "muted" && state != "unmuted")) {
      std::cerr << "unrecognized request: " << line << std::endl;
      return;
    }
    machine_.setDesiredMuted(state == "muted");
    std::cout << R"({"type":"settled","id":)" << id << "}\n" << std::flush;
  }

  void finish() {
    if (finishing_) return;
    finishing_ = true;
    dispatch_source_cancel(input_);
    machine_.setDesiredMuted(false);
    exitIfFinished();
  }

  void exitIfFinished() {
    if (finishing_ && machine_.isIdle()) std::exit(EXIT_SUCCESS);
  }

  CoreAudioOutputs outputs_{[this] {
    machine_.onOutputsChanged();
    exitIfFinished();
  }};
  MainQueueScheduler scheduler_{[this] { exitIfFinished(); }};
  OutputMuteMachine machine_{outputs_, scheduler_, printTransition};
  dispatch_source_t input_ = nullptr;
  std::string pending_;
  bool finishing_ = false;
};

}  // namespace

int main() {
  // The app may be gone while there is still a profile to unmute.
  signal(SIGPIPE, SIG_IGN);
  auto* service = new Service();
  service->start();
  dispatch_main();
}
