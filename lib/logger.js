import { EventEmitter } from 'node:events';

const MAX_LOGS = 400;

export class Logger extends EventEmitter {
  constructor(maxLogs = MAX_LOGS) {
    super();
    this.maxLogs = maxLogs;
    this.entries = [];
    this.seq = 1;
  }

  _push(level, category, message, detail = null) {
    const entry = {
      id: this.seq++,
      time: new Date().toISOString(),
      level,
      category,
      message,
      detail: detail ?? undefined,
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxLogs) {
      this.entries.splice(0, this.entries.length - this.maxLogs);
    }
    this.emit('log', entry);
    return entry;
  }

  info(category, message, detail) {
    return this._push('info', category, message, detail);
  }

  success(category, message, detail) {
    return this._push('success', category, message, detail);
  }

  warn(category, message, detail) {
    return this._push('warn', category, message, detail);
  }

  error(category, message, detail) {
    return this._push('error', category, message, detail);
  }

  list({ level, limit = 200 } = {}) {
    let items = this.entries;
    if (level && level !== 'all') {
      items = items.filter((entry) => entry.level === level);
    }
    const count = Math.max(1, Math.min(Number(limit) || 200, this.maxLogs));
    return items.slice(-count).reverse();
  }

  clear() {
    this.entries = [];
    this.emit('clear');
  }
}
