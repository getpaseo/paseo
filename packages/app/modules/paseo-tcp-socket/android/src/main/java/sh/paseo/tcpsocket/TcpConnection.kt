package sh.paseo.tcpsocket

import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.Base64
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/** What a connection reports to JavaScript: bytes as they arrive, then exactly one close. */
interface TcpConnectionListener {
  fun onData(id: String, base64: String)

  /** [error] is null for an orderly end, from either side. */
  fun onClosed(id: String, error: String?)
}

/**
 * One TCP connection. Reading starts only on [resume], once JavaScript has somewhere to put the
 * bytes; writes go through one thread in order, so JavaScript never waits on the network.
 */
class TcpConnection private constructor(
  val id: String,
  private val socket: Socket,
  private val listener: TcpConnectionListener,
) {
  private val writer: ExecutorService = Executors.newSingleThreadExecutor { task ->
    Thread(task, "paseo-tcp-write").apply { isDaemon = true }
  }
  private val reading = AtomicBoolean(false)
  private val closed = AtomicBoolean(false)

  fun resume() {
    if (!reading.compareAndSet(false, true)) return
    Thread({ read() }, "paseo-tcp-read").apply { isDaemon = true }.start()
  }

  fun write(base64: String) {
    val bytes = Base64.getDecoder().decode(base64)
    try {
      writer.execute {
        try {
          socket.getOutputStream().write(bytes)
        } catch (error: IOException) {
          close(error.message ?: "Write failed")
        }
      }
    } catch (_: RejectedExecutionException) {
      // Closed already; the close was reported when it happened.
    }
  }

  fun close(error: String? = null) {
    if (!closed.compareAndSet(false, true)) return
    try {
      socket.close()
    } catch (_: IOException) {
    }
    writer.shutdown()
    listener.onClosed(id, error)
  }

  private fun read() {
    val buffer = ByteArray(READ_BUFFER_BYTES)
    try {
      val input = socket.getInputStream()
      while (true) {
        val count = input.read(buffer)
        if (count < 0) break
        listener.onData(id, Base64.getEncoder().encodeToString(buffer.copyOf(count)))
      }
      close()
    } catch (error: IOException) {
      // Closing the socket from this side also ends the read with an exception; that close has
      // been reported already, and close() ignores this one.
      close(error.message ?: "Read failed")
    }
  }

  companion object {
    private const val READ_BUFFER_BYTES = 64 * 1024

    /** Connects, blocking the calling thread for up to [timeoutMs]. */
    @Throws(IOException::class)
    fun open(
      id: String,
      host: String,
      port: Int,
      timeoutMs: Int,
      listener: TcpConnectionListener,
    ): TcpConnection {
      val socket = Socket()
      try {
        socket.tcpNoDelay = true
        socket.keepAlive = true
        socket.connect(InetSocketAddress(host, port), timeoutMs)
      } catch (error: IOException) {
        socket.close()
        throw error
      }
      return TcpConnection(id, socket, listener)
    }
  }
}
