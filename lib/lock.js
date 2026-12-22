// lib/lock.js
/**
 * 进程内 single-flight 锁：自动定时器和面板手动路由共用同一把锁，
 * 避免两边同时跑巡检/守护/发布互相踩状态文件。
 */
export function createLocks() {
  const held = new Set()
  return {
    tryAcquire(name) {
      const key = String(name ?? '')
      if (!key || held.has(key)) return false
      held.add(key)
      return true
    },
    release(name) {
      held.delete(String(name ?? ''))
    },
    isHeld(name) {
      return held.has(String(name ?? ''))
    },
  }
}
