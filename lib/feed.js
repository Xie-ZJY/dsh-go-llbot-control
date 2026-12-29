// 同一轮只探测一次，所有面板共享结果。最后一个订阅离开后不再调度。
export function createFeed(probe) {
  const subscriptions = new Set()
  let timer
  let pending = false

  async function tick() {
    if (pending || !subscriptions.size) return
    pending = true
    clearTimeout(timer)
    try {
      await probe()
    } catch {
      // 短暂读取失败仍可展示上一帧，下次轮询重试。
    } finally {
      pending = false
    }
    for (const sub of subscriptions) sub.push()
    if (!subscriptions.size) return
    const delay = Math.min(...Array.from(subscriptions, sub => sub.interval))
    timer = setTimeout(tick, delay)
    timer.unref?.()
  }

  function subscribe(render, emit, interval = 3000) {
    const sub = {
      interval,
      push() {
        try {
          emit(render())
        } catch {
          // 一个已关闭的面板不应中断其他订阅。
        }
      },
    }
    subscriptions.add(sub)
    sub.push()
    void tick()
    return () => {
      subscriptions.delete(sub)
      if (!subscriptions.size) clearTimeout(timer)
    }
  }

  function dispose() {
    subscriptions.clear()
    clearTimeout(timer)
  }

  return { subscribe, dispose }
}
