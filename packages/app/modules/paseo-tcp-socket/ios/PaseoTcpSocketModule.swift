import ExpoModulesCore
import Foundation
import Network

/// TCP sockets for the app's own SSH client, with bytes carried as base64 both ways. The same
/// calls and events as the Android module.
public class PaseoTcpSocketModule: Module {
  private let connections = TcpConnectionRegistry()

  public func definition() -> ModuleDefinition {
    Name("PaseoTcpSocket")

    Events("data", "closed")

    AsyncFunction("connect") { (host: String, port: Int, timeoutMs: Int, promise: Promise) in
      guard (1...65535).contains(port), let endpointPort = NWEndpoint.Port(rawValue: UInt16(port))
      else {
        promise.reject("ERR_TCP_CONNECT", "Invalid port \(port)")
        return
      }
      let events = TcpConnectionEvents(
        onData: { [weak self] id, base64 in
          self?.sendEvent("data", ["id": id, "data": base64])
        },
        onClosed: { [weak self] id, error in
          self?.connections.remove(id)
          self?.sendEvent("closed", ["id": id, "error": error])
        }
      )
      TcpConnection.open(
        id: UUID().uuidString,
        host: host,
        port: endpointPort,
        timeoutMs: max(1, timeoutMs),
        events: events
      ) { [weak self] result in
        switch result {
        case .success(let connection):
          self?.connections.add(connection)
          promise.resolve(connection.id)
        case .failure(let error):
          promise.reject("ERR_TCP_CONNECT", error.message)
        }
      }
    }

    Function("resume") { (id: String) -> Void in
      self.connections.get(id)?.resume()
    }

    Function("write") { (id: String, data: String) -> Void in
      self.connections.get(id)?.write(base64: data)
    }

    Function("close") { (id: String) -> Void in
      self.connections.get(id)?.close()
    }

    OnDestroy { self.connections.closeAll() }
  }
}

/// What a connection reports to JavaScript: bytes as they arrive, then exactly one close.
struct TcpConnectionEvents {
  let onData: (_ id: String, _ base64: String) -> Void
  /// `error` is nil for an orderly end, from either side.
  let onClosed: (_ id: String, _ error: String?) -> Void
}

struct TcpConnectError: Error {
  let message: String
}

/// The platform's sentence for a network error, such as "Connection refused".
func describe(_ error: NWError) -> String {
  switch error {
  case .posix(let code):
    return String(cString: strerror(code.rawValue))
  case .dns(let code):
    return "Could not resolve the host name (DNS error \(code))"
  default:
    return error.debugDescription
  }
}

/// One TCP connection. Reading starts only on `resume`, once JavaScript has somewhere to put the
/// bytes. All state lives on the connection's own queue, and sends go out in order.
final class TcpConnection {
  let id: String
  private let connection: NWConnection
  private let queue: DispatchQueue
  private let events: TcpConnectionEvents
  private var reading = false
  private var closed = false
  private var closeReported = false
  private var closeError: String?

  private init(id: String, connection: NWConnection, queue: DispatchQueue, events: TcpConnectionEvents) {
    self.id = id
    self.connection = connection
    self.queue = queue
    self.events = events
    connection.stateUpdateHandler = { [weak self] state in
      if case .failed(let error) = state { self?.finish(error: describe(error)) }
    }
  }

  /// Connects, and completes on the connection's queue once it is ready or has failed. A host
  /// that refuses or cannot be reached fails at once: Network would otherwise wait and retry.
  static func open(
    id: String,
    host: String,
    port: NWEndpoint.Port,
    timeoutMs: Int,
    events: TcpConnectionEvents,
    completion: @escaping (Result<TcpConnection, TcpConnectError>) -> Void
  ) {
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    tcp.enableKeepalive = true
    tcp.connectionTimeout = max(1, (timeoutMs + 999) / 1000)
    let connection = NWConnection(
      host: NWEndpoint.Host(host),
      port: port,
      using: NWParameters(tls: nil, tcp: tcp)
    )
    let queue = DispatchQueue(label: "sh.paseo.tcpsocket.\(id)")
    var settled = false
    func settle(_ result: Result<TcpConnection, TcpConnectError>) {
      guard !settled else { return }
      settled = true
      if case .failure = result {
        connection.stateUpdateHandler = nil
        connection.cancel()
      }
      completion(result)
    }
    connection.stateUpdateHandler = { state in
      switch state {
      case .ready:
        settle(.success(TcpConnection(id: id, connection: connection, queue: queue, events: events)))
      case .waiting(let error), .failed(let error):
        settle(.failure(TcpConnectError(message: describe(error))))
      case .cancelled:
        settle(.failure(TcpConnectError(message: "The connection was cancelled")))
      default:
        break
      }
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) {
      settle(.failure(TcpConnectError(message: "Timed out after \(timeoutMs) ms")))
    }
  }

  func resume() {
    queue.async {
      guard !self.reading else { return }
      self.reading = true
      if self.closed {
        self.reportClose()
      } else {
        self.receive()
      }
    }
  }

  func write(base64: String) {
    guard let data = Data(base64Encoded: base64) else { return }
    queue.async {
      guard !self.closed else { return }
      self.connection.send(
        content: data,
        completion: .contentProcessed { [weak self] error in
          guard let self, let error else { return }
          self.finish(error: describe(error))
        }
      )
    }
  }

  /// Closes from this side; JavaScript hears of it at once, even before reading started.
  func close() {
    queue.async {
      self.finish(error: nil)
      self.reading = true
      self.reportClose()
    }
  }

  private func receive() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) {
      [weak self] data, _, isComplete, error in
      guard let self, !self.closed else { return }
      if let data, !data.isEmpty {
        self.events.onData(self.id, data.base64EncodedString())
      }
      if let error {
        self.finish(error: describe(error))
      } else if isComplete {
        self.finish(error: nil)
      } else {
        self.receive()
      }
    }
  }

  /// Ends the connection once. Cancelling fails any sends and the read still pending; those
  /// arrive after `closed` is set and change nothing.
  private func finish(error: String?) {
    guard !closed else { return }
    closed = true
    closeError = error
    connection.stateUpdateHandler = nil
    connection.cancel()
    reportClose()
  }

  /// A close before `resume` waits for it, as a read error would on Android.
  private func reportClose() {
    guard closed, reading, !closeReported else { return }
    closeReported = true
    events.onClosed(id, closeError)
  }
}

final class TcpConnectionRegistry {
  private let lock = NSLock()
  private var connections: [String: TcpConnection] = [:]

  func add(_ connection: TcpConnection) {
    lock.lock()
    connections[connection.id] = connection
    lock.unlock()
  }

  func get(_ id: String) -> TcpConnection? {
    lock.lock()
    defer { lock.unlock() }
    return connections[id]
  }

  func remove(_ id: String) {
    lock.lock()
    connections.removeValue(forKey: id)
    lock.unlock()
  }

  func closeAll() {
    lock.lock()
    let all = Array(connections.values)
    connections.removeAll()
    lock.unlock()
    for connection in all { connection.close() }
  }
}
