package sh.paseo.tcpsocket

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** TCP sockets for the app's own SSH client, with bytes carried as base64 both ways. */
class PaseoTcpSocketModule : Module() {
  private val connections = ConcurrentHashMap<String, TcpConnection>()

  private val listener =
    object : TcpConnectionListener {
      override fun onData(id: String, base64: String) {
        sendEvent("data", mapOf("id" to id, "data" to base64))
      }

      override fun onClosed(id: String, error: String?) {
        connections.remove(id)
        sendEvent("closed", mapOf("id" to id, "error" to error))
      }
    }

  override fun definition() = ModuleDefinition {
    Name("PaseoTcpSocket")

    Events("data", "closed")

    // On its own thread: a slow host would otherwise hold up every other call to this module.
    AsyncFunction("connect") { host: String, port: Int, timeoutMs: Int, promise: Promise ->
      val id = UUID.randomUUID().toString()
      Thread(
        {
          try {
            connections[id] = TcpConnection.open(id, host, port, timeoutMs, listener)
            promise.resolve(id)
          } catch (error: IOException) {
            promise.reject("ERR_TCP_CONNECT", error.message ?: error.toString(), error)
          }
        },
        "paseo-tcp-connect",
      )
        .apply { isDaemon = true }
        .start()
    }

    Function("resume") { id: String -> connections[id]?.resume() }

    Function("write") { id: String, data: String -> connections[id]?.write(data) }

    Function("close") { id: String -> connections[id]?.close() }

    OnDestroy {
      for (connection in connections.values) connection.close()
      connections.clear()
    }
  }
}
