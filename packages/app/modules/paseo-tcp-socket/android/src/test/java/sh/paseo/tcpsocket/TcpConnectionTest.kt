package sh.paseo.tcpsocket

import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Base64
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class TcpConnectionTest {
  private class Recorder : TcpConnectionListener {
    val data = LinkedBlockingQueue<String>()
    val closes = LinkedBlockingQueue<Pair<String, String?>>()

    override fun onData(id: String, base64: String) {
      data.add(base64)
    }

    override fun onClosed(id: String, error: String?) {
      closes.add(id to error)
    }

    fun received(length: Int): String {
      val bytes = StringBuilder()
      while (bytes.length < length) {
        val chunk = data.poll(2, TimeUnit.SECONDS) ?: throw AssertionError("no data")
        bytes.append(String(Base64.getDecoder().decode(chunk)))
      }
      return bytes.toString()
    }
  }

  private fun encode(text: String) = Base64.getEncoder().encodeToString(text.toByteArray())

  private fun loopbackServer() = ServerSocket(0, 1, InetAddress.getLoopbackAddress())

  @Test fun readsOnlyAfterResumeAndWritesInOrder() {
    loopbackServer().use { server ->
      val recorder = Recorder()
      val connection = TcpConnection.open("a", "127.0.0.1", server.localPort, 2_000, recorder)
      val peer = server.accept()
      peer.getOutputStream().write("SSH-2.0-test\r\n".toByteArray())

      assertNull(recorder.data.poll(200, TimeUnit.MILLISECONDS))
      connection.resume()
      assertEquals("SSH-2.0-test\r\n", recorder.received(14))

      connection.write(encode("one"))
      connection.write(encode("two"))
      val written = ByteArray(6)
      DataInputStream(peer.getInputStream()).readFully(written)
      assertEquals("onetwo", String(written))

      peer.close()
      assertEquals("a" to null, recorder.closes.poll(2, TimeUnit.SECONDS))
    }
  }

  @Test fun closingFromThisSideReportsOneCloseWithoutAnError() {
    loopbackServer().use { server ->
      val recorder = Recorder()
      val connection = TcpConnection.open("b", "127.0.0.1", server.localPort, 2_000, recorder)
      server.accept().use {
        connection.resume()
        connection.close()
        connection.write(encode("ignored"))

        assertEquals("b" to null, recorder.closes.poll(2, TimeUnit.SECONDS))
        assertNull(recorder.closes.poll(300, TimeUnit.MILLISECONDS))
      }
    }
  }

  @Test fun aRefusedConnectionThrows() {
    val port = loopbackServer().use { it.localPort }

    assertThrows(IOException::class.java) {
      TcpConnection.open("c", "127.0.0.1", port, 2_000, Recorder())
    }
  }
}
