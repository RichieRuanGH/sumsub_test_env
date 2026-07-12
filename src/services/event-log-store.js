'use strict';
/**
 * 通用事件日志环形缓冲区工厂。
 * Generic event log ring-buffer factory.
 * 供 fb-event-log.js / tr-event-log.js 创建各自的单例实例使用。
 * Used by fb-event-log.js / tr-event-log.js to create their own singleton instances.
 *
 * @param {number} maxSize 最大保留条数，超出后丢弃最旧的一条
 * @param {number} maxSize Maximum number of entries to keep; the oldest is dropped once exceeded
 */
function createEventLogStore(maxSize = 20) {
  const store = [];

  return {
    /** 新事件插入到最前面（最新在前） */
    /** New events are inserted at the front (newest first) */
    add(event) {
      store.unshift(event);
      if (store.length > maxSize) store.pop();
    },
    /** 取最近 limit 条（默认全部，受 maxSize 约束） */
    /** Get the most recent `limit` entries (defaults to all, bounded by maxSize) */
    recent(limit = maxSize) {
      return store.slice(0, limit);
    },
    /** 按条件查找第一条匹配的事件（返回的是原对象引用，可直接修改字段） */
    /** Find the first matching event by predicate (returns the original object reference, fields can be modified directly) */
    find(predicate) {
      return store.find(predicate);
    },
    /** 按索引取事件（原对象引用） */
    /** Get an event by index (original object reference) */
    at(index) {
      return store[index];
    },
  };
}

module.exports = createEventLogStore;
