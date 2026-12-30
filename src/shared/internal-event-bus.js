// @ts-check
import { EventEmitter } from 'node:events';

/**
 * @typedef {'file_watch' | 'download_complete' | 'download_failed' | 'connector_webhook' | 'connector_webhook_result'} InternalEventKind
 */

/**
 * @typedef {Object} InternalBusEvent
 * @property {InternalEventKind} type
 * @property {string} timestamp
 * @property {Record<string, unknown>} payload
 */

/**
 * Lightweight bounded internal event bus connecting `local-folder` (`file_watch`),
 * `local-download` (`download_complete` / `download_failed`), `local-connector` (`connector_webhook`),
 * and `local-automation` event-driven workflow triggers.
 */
export class InternalEventBus {
  constructor() {
    this._emitter = new EventEmitter();
    this._emitter.setMaxListeners(100);
  }

  /**
   * Emits a typed internal event.
   *
   * @param {InternalEventKind} type
   * @param {Record<string, unknown>} payload
   */
  publish(type, payload) {
    /** @type {InternalBusEvent} */
    const evt = {
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    this._emitter.emit(type, evt);
    this._emitter.emit('*', evt);
  }

  /**
   * Subscribes to a specific event type (or `'*'` for all events).
   * Returns an unsubscribe function.
   *
   * @param {InternalEventKind | '*'} type
   * @param {(evt: InternalBusEvent) => void} listener
   * @returns {() => void}
   */
  subscribe(type, listener) {
    this._emitter.on(type, listener);
    return () => {
      this._emitter.off(type, listener);
    };
  }
}

export const sharedEventBus = new InternalEventBus();
