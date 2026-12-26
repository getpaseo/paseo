import Foundation

protocol SwitchCoverEffects: AnyObject {
  func showCover()
  func hideCover()
  func showSpinner()
  func scheduleSpinner(delayMs: Int)
  func cancelSpinner()
  func hasNonZeroDeckBounds() -> Bool
}

/**
 * Pure main-thread state machine mirroring Android's `SwitchCoverStateMachine`.
 */
final class SwitchCoverStateMachine {
  static let defaultSpinnerDelayMs = 180

  private weak var effects: SwitchCoverEffects?
  private let spinnerDelayMs: Int

  private(set) var activeSwitchId: Int = 0
  private(set) var isCovering: Bool = false
  private(set) var isSpinnerVisible: Bool = false
  private(set) var mountedSwitchId: Int = 0
  private(set) var mountedLiftOnMount: Bool = false
  private(set) var liftRequestedSwitchId: Int = 0
  private var pendingLayoutLift: Bool = false

  init(effects: SwitchCoverEffects, spinnerDelayMs: Int = SwitchCoverStateMachine.defaultSpinnerDelayMs) {
    self.effects = effects
    self.spinnerDelayMs = spinnerDelayMs
  }

  func cover(switchId: Int) {
    guard switchId > 0 else { return }
    if isCovering && switchId < activeSwitchId { return }

    let wasCovering = isCovering
    activeSwitchId = switchId
    isCovering = true
    mountedSwitchId = 0
    mountedLiftOnMount = false
    liftRequestedSwitchId = 0
    pendingLayoutLift = false

    if !wasCovering {
      isSpinnerVisible = false
      effects?.showCover()
      effects?.scheduleSpinner(delayMs: spinnerDelayMs)
    }
  }

  func onSpinnerTimerFired() {
    guard isCovering, !isSpinnerVisible else { return }
    isSpinnerVisible = true
    effects?.showSpinner()
  }

  func noteMounted(switchId: Int, liftOnMount: Bool) {
    guard isCovering, switchId > 0, switchId == activeSwitchId else { return }
    mountedSwitchId = switchId
    if liftOnMount {
      mountedLiftOnMount = true
    }
  }

  func requestUncover(switchId: Int, force: Bool) {
    guard isCovering else { return }
    if force {
      if switchId <= 0 || activeSwitchId <= switchId {
        liftNow()
      }
      return
    }
    guard switchId == activeSwitchId else { return }
    liftRequestedSwitchId = switchId
    if mountedSwitchId == activeSwitchId {
      tryLiftOrDeferToLayout()
    }
  }

  func onDidMountItems() {
    guard isCovering, canLiftActiveSwitch() else { return }
    tryLiftOrDeferToLayout()
  }

  func onLayoutOrPreDraw() {
    guard pendingLayoutLift else { return }
    guard isCovering, canLiftActiveSwitch() else {
      pendingLayoutLift = false
      return
    }
    if effects?.hasNonZeroDeckBounds() == true {
      liftNow()
    }
  }

  func reset() {
    activeSwitchId = 0
    isCovering = false
    isSpinnerVisible = false
    mountedSwitchId = 0
    mountedLiftOnMount = false
    liftRequestedSwitchId = 0
    pendingLayoutLift = false
    effects?.cancelSpinner()
    effects?.hideCover()
  }

  private func canLiftActiveSwitch() -> Bool {
    mountedSwitchId == activeSwitchId &&
      (mountedLiftOnMount || liftRequestedSwitchId == activeSwitchId)
  }

  private func tryLiftOrDeferToLayout() {
    if effects?.hasNonZeroDeckBounds() == true {
      liftNow()
    } else {
      pendingLayoutLift = true
    }
  }

  private func liftNow() {
    activeSwitchId = 0
    isCovering = false
    isSpinnerVisible = false
    mountedSwitchId = 0
    mountedLiftOnMount = false
    liftRequestedSwitchId = 0
    pendingLayoutLift = false
    effects?.cancelSpinner()
    effects?.hideCover()
  }
}
