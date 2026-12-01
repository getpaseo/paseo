package sh.paseo.liveupdates

/** Owns the JS task until following ends, including starts canceled before service delivery. */
internal class FollowTask(private val acquire: (String) -> (() -> Unit)) {
  private var followId: String? = null
  private var release: (() -> Unit)? = null

  fun start(id: String) {
    clear()
    val acquired = acquire(id)
    followId = id
    release = acquired
  }

  fun stop(id: String) {
    if (followId == id) clear()
  }

  fun clear() {
    val previous = release
    followId = null
    release = null
    previous?.invoke()
  }
}
