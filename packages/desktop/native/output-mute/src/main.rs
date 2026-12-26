use std::env;
use std::process::ExitCode;

use rn_gpui_output_mute::{AudioOutputBackend, SystemAudioOutput};

const USAGE: &str = "usage: paseo-output-mute <mute | unmute <device_id>>";

#[derive(Clone, Debug, PartialEq, Eq)]
enum Command {
    Mute,
    Unmute(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum RunOutcome {
    NoOp,
    Muted(String),
    Unmuted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum CliError {
    Usage(&'static str),
    ActionFailed(&'static str),
}

fn parse_command<I, S>(args: I) -> Result<Command, CliError>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut iter = args.into_iter().map(Into::into);
    let Some(subcommand) = iter.next() else {
        return Err(CliError::Usage(USAGE));
    };

    match subcommand.as_str() {
        "mute" => {
            if iter.next().is_some() {
                return Err(CliError::Usage(USAGE));
            }
            Ok(Command::Mute)
        }
        "unmute" => {
            let Some(device_id) = iter.next() else {
                return Err(CliError::Usage(USAGE));
            };
            if iter.next().is_some() || device_id.trim().is_empty() {
                return Err(CliError::Usage(USAGE));
            }
            Ok(Command::Unmute(device_id))
        }
        _ => Err(CliError::Usage(USAGE)),
    }
}

fn run_command<B: AudioOutputBackend>(
    command: Command,
    backend: &B,
) -> Result<RunOutcome, CliError> {
    match command {
        Command::Mute => {
            let Some(device) = backend.read_default_output() else {
                return Ok(RunOutcome::NoOp);
            };
            if device.is_muted {
                return Ok(RunOutcome::NoOp);
            }
            if !backend.set_mute(&device.device_id, true) {
                return Err(CliError::ActionFailed(
                    "failed to mute default audio output",
                ));
            }
            Ok(RunOutcome::Muted(device.device_id))
        }
        Command::Unmute(device_id) => {
            if !backend.set_mute(&device_id, false) {
                return Err(CliError::ActionFailed(
                    "failed to restore muted audio output",
                ));
            }
            Ok(RunOutcome::Unmuted)
        }
    }
}

fn main() -> ExitCode {
    let command = match parse_command(env::args().skip(1)) {
        Ok(command) => command,
        Err(CliError::Usage(message)) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
        Err(CliError::ActionFailed(message)) => {
            eprintln!("{message}");
            return ExitCode::FAILURE;
        }
    };

    match run_command(command, &SystemAudioOutput) {
        Ok(RunOutcome::Muted(device_id)) => {
            println!("{device_id}");
            ExitCode::SUCCESS
        }
        Ok(RunOutcome::NoOp | RunOutcome::Unmuted) => ExitCode::SUCCESS,
        Err(CliError::Usage(message)) => {
            eprintln!("{message}");
            ExitCode::from(2)
        }
        Err(CliError::ActionFailed(message)) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use rn_gpui_output_mute::OutputDeviceState;

    use super::*;

    struct FakeAudioBackend {
        default_output: Mutex<Option<OutputDeviceState>>,
        set_mute_succeeds: Mutex<bool>,
        set_calls: Mutex<Vec<(String, bool)>>,
    }

    impl FakeAudioBackend {
        fn new(default_output: Option<OutputDeviceState>) -> Self {
            Self {
                default_output: Mutex::new(default_output),
                set_mute_succeeds: Mutex::new(true),
                set_calls: Mutex::new(Vec::new()),
            }
        }

        fn set_mute_succeeds(&self, succeeds: bool) {
            *self.set_mute_succeeds.lock().unwrap() = succeeds;
        }

        fn set_calls(&self) -> Vec<(String, bool)> {
            self.set_calls.lock().unwrap().clone()
        }
    }

    impl AudioOutputBackend for FakeAudioBackend {
        fn read_default_output(&self) -> Option<OutputDeviceState> {
            self.default_output.lock().unwrap().clone()
        }

        fn set_mute(&self, device_id: &str, muted: bool) -> bool {
            self.set_calls
                .lock()
                .unwrap()
                .push((device_id.to_string(), muted));
            *self.set_mute_succeeds.lock().unwrap()
        }
    }

    #[test]
    fn parses_mute_and_unmute_commands() {
        assert_eq!(parse_command(["mute"]), Ok(Command::Mute));
        assert_eq!(
            parse_command(["unmute", "{0.0.0.00000000}.{abc-123}"]),
            Ok(Command::Unmute("{0.0.0.00000000}.{abc-123}".to_string()))
        );
    }

    #[test]
    fn rejects_invalid_or_incomplete_arguments() {
        assert!(matches!(
            parse_command::<[&str; 0], _>([]),
            Err(CliError::Usage(_))
        ));
        assert!(matches!(
            parse_command(["mute", "extra"]),
            Err(CliError::Usage(_))
        ));
        assert!(matches!(
            parse_command(["unmute"]),
            Err(CliError::Usage(_))
        ));
        assert!(matches!(
            parse_command(["unmute", ""]),
            Err(CliError::Usage(_))
        ));
        assert!(matches!(
            parse_command(["unmute", "   "]),
            Err(CliError::Usage(_))
        ));
        assert!(matches!(
            parse_command(["unmute", "dev-1", "extra"]),
            Err(CliError::Usage(_))
        ));
        assert!(matches!(
            parse_command(["status"]),
            Err(CliError::Usage(_))
        ));
    }

    #[test]
    fn mute_mutes_unmuted_default_output_and_returns_pinned_device_id() {
        let backend = FakeAudioBackend::new(Some(OutputDeviceState {
            device_id: "{0.0.0.00000000}.{speakers}".to_string(),
            is_muted: false,
        }));

        let result = run_command(Command::Mute, &backend);
        assert_eq!(
            result,
            Ok(RunOutcome::Muted("{0.0.0.00000000}.{speakers}".to_string()))
        );
        assert_eq!(
            backend.set_calls(),
            vec![("{0.0.0.00000000}.{speakers}".to_string(), true)]
        );
    }

    #[test]
    fn mute_is_noop_when_already_muted() {
        let backend = FakeAudioBackend::new(Some(OutputDeviceState {
            device_id: "{0.0.0.00000000}.{speakers}".to_string(),
            is_muted: true,
        }));

        assert_eq!(run_command(Command::Mute, &backend), Ok(RunOutcome::NoOp));
        assert!(backend.set_calls().is_empty());
    }

    #[test]
    fn mute_is_noop_when_no_audio_output_exists() {
        let backend = FakeAudioBackend::new(None);

        assert_eq!(run_command(Command::Mute, &backend), Ok(RunOutcome::NoOp));
        assert!(backend.set_calls().is_empty());
    }

    #[test]
    fn mute_reports_error_when_backend_fails_to_apply_mute() {
        let backend = FakeAudioBackend::new(Some(OutputDeviceState {
            device_id: "{0.0.0.00000000}.{speakers}".to_string(),
            is_muted: false,
        }));
        backend.set_mute_succeeds(false);

        assert!(matches!(
            run_command(Command::Mute, &backend),
            Err(CliError::ActionFailed(_))
        ));
        assert_eq!(
            backend.set_calls(),
            vec![("{0.0.0.00000000}.{speakers}".to_string(), true)]
        );
    }

    #[test]
    fn unmute_targets_exact_pinned_device_id() {
        // Default output changed to headphones, or is absent; unmute must still target speakers.
        let backend = FakeAudioBackend::new(Some(OutputDeviceState {
            device_id: "{0.0.0.00000000}.{headphones}".to_string(),
            is_muted: false,
        }));

        let result = run_command(
            Command::Unmute("{0.0.0.00000000}.{speakers}".to_string()),
            &backend,
        );
        assert_eq!(result, Ok(RunOutcome::Unmuted));
        assert_eq!(
            backend.set_calls(),
            vec![("{0.0.0.00000000}.{speakers}".to_string(), false)]
        );
    }

    #[test]
    fn unmute_reports_error_when_backend_fails_to_unmute() {
        let backend = FakeAudioBackend::new(None);
        backend.set_mute_succeeds(false);

        assert!(matches!(
            run_command(
                Command::Unmute("{0.0.0.00000000}.{speakers}".to_string()),
                &backend,
            ),
            Err(CliError::ActionFailed(_))
        ));
        assert_eq!(
            backend.set_calls(),
            vec![("{0.0.0.00000000}.{speakers}".to_string(), false)]
        );
    }
}
