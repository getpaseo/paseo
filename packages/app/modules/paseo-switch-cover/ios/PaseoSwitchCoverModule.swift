import CoreFoundation
import ExpoModulesCore
import UIKit

public class PaseoSwitchCoverModule: Module {
  private func runOnMainFifo(_ action: @escaping () -> Void) {
    if Thread.isMainThread {
      action()
    } else {
      DispatchQueue.main.async(execute: action)
    }
  }

  public func definition() -> ModuleDefinition {
    Name("PaseoSwitchCover")

    Function("cover") { (switchId: Int) in
      guard let appContext = self.appContext else { return }
      let coordinator = SwitchCoverCoordinator.forAppContext(appContext)
      self.runOnMainFifo { coordinator.cover(switchId: switchId) }
    }

    Function("requestUncover") { (switchId: Int, force: Bool) in
      guard let appContext = self.appContext else { return }
      let coordinator = SwitchCoverCoordinator.forAppContext(appContext)
      self.runOnMainFifo { coordinator.requestUncover(switchId: switchId, force: force) }
    }

    OnDestroy {
      guard let appContext = self.appContext else { return }
      if let coordinator = SwitchCoverCoordinator.remove(for: appContext) {
        self.runOnMainFifo { coordinator.destroy() }
      }
    }

    View(SwitchCoverHostView.self) {
      ViewName("SwitchCoverHostView")

      Prop("coverColor") { (view: SwitchCoverHostView, color: UIColor) in
        view.setCoverColor(color)
      }

      Prop("spinnerColor") { (view: SwitchCoverHostView, color: UIColor) in
        view.setSpinnerColor(color)
      }
    }

    View(SwitchMountMarker.self) {
      ViewName("SwitchMountMarker")

      Prop("switchId") { (view: SwitchMountMarker, switchId: Int) in
        view.switchId = switchId
      }

      Prop("liftOnMount") { (view: SwitchMountMarker, liftOnMount: Bool) in
        view.liftOnMount = liftOnMount
      }

      OnViewDidUpdateProps { (view: SwitchMountMarker) in
        view.reportMountIfAttached()
      }
    }
  }
}

final class SwitchCoverCoordinator {
  private static let lock = NSLock()
  private static let byAppContext = NSMapTable<AppContext, SwitchCoverCoordinator>.weakToStrongObjects()

  private weak var host: SwitchCoverHostView?

  static func forAppContext(_ appContext: AppContext) -> SwitchCoverCoordinator {
    lock.lock()
    defer { lock.unlock() }
    if let existing = byAppContext.object(forKey: appContext) {
      return existing
    }
    let created = SwitchCoverCoordinator()
    byAppContext.setObject(created, forKey: appContext)
    return created
  }

  static func remove(for appContext: AppContext) -> SwitchCoverCoordinator? {
    lock.lock()
    defer { lock.unlock() }
    let existing = byAppContext.object(forKey: appContext)
    byAppContext.removeObject(forKey: appContext)
    return existing
  }

  func attachHost(_ view: SwitchCoverHostView) {
    host = view
  }

  func detachHost(_ view: SwitchCoverHostView) {
    if host === view {
      host = nil
    }
  }

  func cover(switchId: Int) {
    host?.cover(switchId: switchId)
  }

  func requestUncover(switchId: Int, force: Bool) {
    host?.requestUncover(switchId: switchId, force: force)
  }

  func noteMounted(switchId: Int, liftOnMount: Bool) {
    host?.noteMounted(switchId: switchId, liftOnMount: liftOnMount)
  }

  func destroy() {
    host?.destroyCoverState()
    host = nil
  }
}

final class SwitchCoverHostView: ExpoView, SwitchCoverEffects {
  private var coordinator: SwitchCoverCoordinator?
  private lazy var stateMachine = SwitchCoverStateMachine(effects: self)

  private let deckContainer = UIView()
  private let maskOverlay = UIView()
  private let spinner = UIActivityIndicatorView(style: .medium)

  private var spinnerWorkItem: DispatchWorkItem?
  private var beforeCommitObserver: CFRunLoopObserver?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    if let appContext {
      coordinator = SwitchCoverCoordinator.forAppContext(appContext)
    }

    deckContainer.backgroundColor = .clear
    addSubview(deckContainer)

    maskOverlay.isHidden = true
    maskOverlay.alpha = 0
    maskOverlay.isUserInteractionEnabled = false
    maskOverlay.accessibilityViewIsModal = false
    maskOverlay.accessibilityElementsHidden = true

    spinner.hidesWhenStopped = true
    spinner.isHidden = true
    spinner.isAccessibilityElement = false
    maskOverlay.addSubview(spinner)

    addSubview(maskOverlay)
  }

  func setCoverColor(_ color: UIColor) {
    maskOverlay.backgroundColor = color
  }

  func setSpinnerColor(_ color: UIColor) {
    spinner.color = color
  }

  override func mountChildComponentView(_ childComponentView: UIView, index: Int) {
    let safeIndex = max(0, min(index, deckContainer.subviews.count))
    deckContainer.insertSubview(childComponentView, at: safeIndex)
  }

  override func unmountChildComponentView(_ childComponentView: UIView, index: Int) {
    childComponentView.removeFromSuperview()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    deckContainer.frame = bounds
    maskOverlay.frame = bounds
    spinner.center = CGPoint(x: bounds.midX, y: bounds.midY)
    stateMachine.onLayoutOrPreDraw()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      coordinator?.attachHost(self)
    } else {
      destroyCoverState()
      coordinator?.detachHost(self)
    }
  }

  func cover(switchId: Int) {
    stateMachine.cover(switchId: switchId)
  }

  func requestUncover(switchId: Int, force: Bool) {
    stateMachine.requestUncover(switchId: switchId, force: force)
  }

  func noteMounted(switchId: Int, liftOnMount: Bool) {
    stateMachine.noteMounted(switchId: switchId, liftOnMount: liftOnMount)
    // Run onDidMountItems at kCFRunLoopBeforeWaiting with order 0 — after RCTPerformMountInstructions
    // finishes every sibling mutation in this transaction and strictly before Core Animation's
    // CATransaction commit observer (order 2,000,000), lifting the cover inside CF before draw.
    scheduleBeforeCommitMountCheck()
  }

  func destroyCoverState() {
    cancelBeforeCommitObserver()
    stateMachine.reset()
  }

  // MARK: - SwitchCoverEffects

  func showCover() {
    maskOverlay.alpha = 1
    maskOverlay.isHidden = false
    maskOverlay.isUserInteractionEnabled = true
    maskOverlay.accessibilityViewIsModal = true
    maskOverlay.accessibilityElementsHidden = false
    deckContainer.accessibilityElementsHidden = true
    spinner.stopAnimating()
    spinner.isHidden = true
    bringSubviewToFront(maskOverlay)
  }

  func hideCover() {
    maskOverlay.alpha = 0
    maskOverlay.isHidden = true
    maskOverlay.isUserInteractionEnabled = false
    maskOverlay.accessibilityViewIsModal = false
    maskOverlay.accessibilityElementsHidden = true
    deckContainer.accessibilityElementsHidden = false
    spinner.stopAnimating()
    spinner.isHidden = true
  }

  func showSpinner() {
    spinner.center = CGPoint(x: bounds.midX, y: bounds.midY)
    spinner.isHidden = false
    spinner.startAnimating()
  }

  func scheduleSpinner(delayMs: Int) {
    cancelSpinner()
    let workItem = DispatchWorkItem { [weak self] in
      self?.spinnerWorkItem = nil
      self?.stateMachine.onSpinnerTimerFired()
    }
    spinnerWorkItem = workItem
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: workItem)
  }

  func cancelSpinner() {
    spinnerWorkItem?.cancel()
    spinnerWorkItem = nil
  }

  func hasNonZeroDeckBounds() -> Bool {
    guard bounds.width > 0, bounds.height > 0,
          deckContainer.bounds.width > 0, deckContainer.bounds.height > 0 else {
      return false
    }
    if let firstChild = deckContainer.subviews.first {
      return firstChild.bounds.width > 0 && firstChild.bounds.height > 0
    }
    return true
  }

  private func scheduleBeforeCommitMountCheck() {
    guard beforeCommitObserver == nil else { return }
    let observer = CFRunLoopObserverCreateWithHandler(
      kCFAllocatorDefault,
      CFRunLoopActivity.beforeWaiting.rawValue,
      false,
      0
    ) { [weak self] _, _ in
      guard let self else { return }
      self.cancelBeforeCommitObserver()
      self.stateMachine.onDidMountItems()
    }
    guard let observer else { return }
    beforeCommitObserver = observer
    CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
  }

  private func cancelBeforeCommitObserver() {
    guard let observer = beforeCommitObserver else { return }
    beforeCommitObserver = nil
    CFRunLoopObserverInvalidate(observer)
  }
}

final class SwitchMountMarker: ExpoView {
  private var coordinator: SwitchCoverCoordinator?

  var switchId: Int = 0
  var liftOnMount: Bool = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    if let appContext {
      coordinator = SwitchCoverCoordinator.forAppContext(appContext)
    }
    isUserInteractionEnabled = false
    isAccessibilityElement = false
    accessibilityElementsHidden = true
  }

  func reportMountIfAttached() {
    guard window != nil, switchId > 0 else { return }
    coordinator?.noteMounted(switchId: switchId, liftOnMount: liftOnMount)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    reportMountIfAttached()
  }
}
