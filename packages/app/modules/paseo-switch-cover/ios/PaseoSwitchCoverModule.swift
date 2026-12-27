import CoreFoundation
import ExpoModulesCore
import UIKit

public class PaseoSwitchCoverModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PaseoSwitchCover")

    Function("cover") { (switchId: Int) in
      guard let appContext = self.appContext else { return }
      SwitchCoverCoordinator.forAppContext(appContext).dispatchCover(switchId: switchId)
    }

    Function("requestUncover") { (switchId: Int, force: Bool) in
      guard let appContext = self.appContext else { return }
      SwitchCoverCoordinator.forAppContext(appContext).dispatchRequestUncover(
        switchId: switchId,
        force: force
      )
    }

    OnDestroy {
      guard let appContext = self.appContext else { return }
      SwitchCoverCoordinator.remove(for: appContext)?.dispatchDestroy()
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

protocol SwitchCoverHost: AnyObject {
  var isCovering: Bool { get }
  var activeSwitchId: Int { get }
  func cover(switchId: Int)
  func requestUncover(switchId: Int, force: Bool)
  func noteMounted(switchId: Int, liftOnMount: Bool)
  func onDidMountItems(pendingUncoverSwitchId: Int)
  func destroyCoverState()
}

final class SwitchCoverCoordinator {
  private static let lock = NSLock()
  private static let byAppContext = NSMapTable<AppContext, SwitchCoverCoordinator>.weakToStrongObjects()

  private let enqueueOnMain: (@escaping () -> Void) -> Void
  private weak var host: SwitchCoverHost?
  // Cross-thread slot written synchronously on the JS thread before dispatching to main so an
  // in-flight CF runloop turn can observe requestUncover(switchId, false) in the beforeWaiting
  // observer before CATransaction commits.
  private let pendingUncoverLock = NSLock()
  private var pendingUncoverSwitchId: Int = 0

  init(enqueueOnMain: @escaping (@escaping () -> Void) -> Void = SwitchCoverCoordinator.runOnMainFifo) {
    self.enqueueOnMain = enqueueOnMain
  }

  private static func runOnMainFifo(_ action: @escaping () -> Void) {
    if Thread.isMainThread {
      action()
    } else {
      DispatchQueue.main.async(execute: action)
    }
  }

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

  func attachHost(_ view: SwitchCoverHost) {
    host = view
  }

  func detachHost(_ view: SwitchCoverHost) {
    if host === view {
      host = nil
    }
  }

  func dispatchCover(switchId: Int) {
    if switchId > 0 {
      pendingUncoverLock.lock()
      pendingUncoverSwitchId = 0
      pendingUncoverLock.unlock()
    }
    enqueueOnMain { [weak self] in
      self?.host?.cover(switchId: switchId)
    }
  }

  func dispatchRequestUncover(switchId: Int, force: Bool) {
    if !force, switchId > 0 {
      pendingUncoverLock.lock()
      pendingUncoverSwitchId = switchId
      pendingUncoverLock.unlock()
    }
    enqueueOnMain { [weak self] in
      self?.host?.requestUncover(switchId: switchId, force: force)
    }
  }

  func dispatchDestroy() {
    enqueueOnMain { [weak self] in
      self?.destroy()
    }
  }

  func noteMounted(switchId: Int, liftOnMount: Bool) {
    host?.noteMounted(switchId: switchId, liftOnMount: liftOnMount)
  }

  func onDidMountItems() {
    guard let activeHost = host else { return }
    let activeId = activeHost.activeSwitchId
    var pendingUncover = 0
    if activeHost.isCovering, activeId > 0 {
      pendingUncoverLock.lock()
      if pendingUncoverSwitchId == activeId {
        pendingUncoverSwitchId = 0
        pendingUncover = activeId
      }
      pendingUncoverLock.unlock()
    }
    activeHost.onDidMountItems(pendingUncoverSwitchId: pendingUncover)
  }

  func destroy() {
    pendingUncoverLock.lock()
    pendingUncoverSwitchId = 0
    pendingUncoverLock.unlock()
    host?.destroyCoverState()
    host = nil
  }
}

final class SwitchCoverHostView: ExpoView, SwitchCoverEffects, SwitchCoverHost {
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

  var isCovering: Bool {
    stateMachine.isCovering
  }

  var activeSwitchId: Int {
    stateMachine.activeSwitchId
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

  func onDidMountItems(pendingUncoverSwitchId: Int) {
    stateMachine.onDidMountItems(pendingUncoverSwitchId: pendingUncoverSwitchId)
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
      if let coordinator = self.coordinator {
        coordinator.onDidMountItems()
      } else {
        self.stateMachine.onDidMountItems()
      }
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
