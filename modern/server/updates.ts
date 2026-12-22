import type { Pool, PoolClient } from 'pg';
import { readSnapshots } from './meetings.js';
import type { Snapshot } from './model.js';

type Subscriber = {
  token: string;
  receive(snapshot: Snapshot | null, getFrame?: () => string): void;
  disconnect(): void;
};

/**
 * 序列化 SSE 快照帧，供广播缓存与单连接首帧复用。
 */
export function formatSnapshotFrame(snapshot: Snapshot): string {
  return `id: ${snapshot.revision}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
}

type MeetingSubscriptions = {
  subscribers: Set<Subscriber>;
  pending: boolean;
  reading: boolean;
  timer?: NodeJS.Timeout;
};

type Listener = {
  ready: Promise<void>;
  client?: PoolClient;
  backoffTimer?: NodeJS.Timeout;
  abortBackoff?: () => void;
  releasedByIdle?: boolean;
};

export class MeetingUpdates {
  private readonly meetings = new Map<string, MeetingSubscriptions>();
  private readonly disconnectTimers = new Map<Subscriber, NodeJS.Timeout>();
  private listener?: Listener;
  private failureCount = 0;
  private nextConnectAt = 0;

  constructor(private readonly pool: Pool) {}

  subscribe(meetingId: string, subscriber: Subscriber) {
    let meeting = this.meetings.get(meetingId);
    if (!meeting) {
      meeting = { subscribers: new Set(), pending: false, reading: false };
      this.meetings.set(meetingId, meeting);
    }
    const { subscribers } = meeting;
    subscribers.add(subscriber);

    return {
      ready: this.listen(),
      unsubscribe: () => {
        const disconnectTimer = this.disconnectTimers.get(subscriber);
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          this.disconnectTimers.delete(subscriber);
        }
        if (!subscribers.delete(subscriber) || subscribers.size) return;
        clearTimeout(meeting.timer);
        this.meetings.delete(meetingId);
        if (!this.meetings.size && this.listener) {
          this.listener.releasedByIdle = true;
          this.release(this.listener);
        }
      },
    };
  }

  private listen() {
    if (this.listener) return this.listener.ready;
    const listener: Listener = { ready: Promise.resolve() };
    this.listener = listener;
    listener.ready = this.connect(listener).catch((error) => {
      // 除无订阅者主动释放外，所有建连/LISTEN 失败（含握手期断连）均推进指数退避。
      if (!listener.releasedByIdle) {
        this.failureCount += 1;
        const exp = Math.min(10_000, 200 * 2 ** Math.min(this.failureCount - 1, 6));
        const jitter = Math.floor(Math.random() * Math.min(200, exp * 0.25));
        this.nextConnectAt = Date.now() + Math.min(10_000, exp + jitter);
        this.release(listener);
      }
      throw error;
    });
    // 防止在订阅者提前退订未 await ready 时触发进程级 unhandledRejection
    listener.ready.catch(() => {});
    return listener.ready;
  }

  private async connect(listener: Listener) {
    const waitMs = this.nextConnectAt - Date.now();
    if (waitMs > 0) {
      await new Promise<void>((resolve) => {
        listener.abortBackoff = resolve;
        listener.backoffTimer = setTimeout(resolve, waitMs);
      });
      listener.backoffTimer = undefined;
      listener.abortBackoff = undefined;
      if (this.listener !== listener) return;
    }
    const client = await this.pool.connect();
    if (this.listener !== listener) {
      client.release(true);
      return;
    }
    listener.client = client;
    client.on('notification', ({ channel, payload }) => {
      if (this.listener === listener && channel === 'console_lite_updates' && payload) {
        const meeting = this.meetings.get(payload);
        if (meeting) this.schedule(payload, meeting);
      }
    });
    client.once('error', () => this.disconnect(listener));
    client.once('end', () => this.disconnect(listener));
    await client.query('listen console_lite_updates');
    if (this.listener !== listener) return;
    this.failureCount = 0;
    this.nextConnectAt = 0;
  }

  private release(listener: Listener) {
    if (this.listener !== listener) return;
    this.listener = undefined;
    if (listener.backoffTimer) {
      clearTimeout(listener.backoffTimer);
      listener.backoffTimer = undefined;
    }
    listener.abortBackoff?.();
    listener.abortBackoff = undefined;
    const client = listener.client;
    listener.client = undefined;
    // LISTEN belongs to the session. Destroy it instead of handing it back to the pool.
    client?.release(true);
  }

  private disconnect(listener: Listener) {
    if (this.listener !== listener) return;
    this.release(listener);
    // 先捕获断开瞬间的旧订阅者快照，再以 0~250ms 微抖动错峰关闭，避免误伤后续新建重连订阅者。
    const stale: Subscriber[] = [];
    for (const meeting of this.meetings.values()) {
      for (const subscriber of meeting.subscribers) stale.push(subscriber);
    }
    for (const subscriber of stale) {
      if (this.disconnectTimers.has(subscriber)) continue;
      const jitterMs = Math.floor(Math.random() * 250);
      const timer = setTimeout(() => {
        this.disconnectTimers.delete(subscriber);
        subscriber.disconnect();
      }, jitterMs);
      this.disconnectTimers.set(subscriber, timer);
    }
  }

  private schedule(meetingId: string, meeting: MeetingSubscriptions) {
    meeting.pending = true;
    if (meeting.timer || meeting.reading) return;
    meeting.timer = setTimeout(() => void this.refresh(meetingId, meeting), 50);
  }

  private async refresh(meetingId: string, meeting: MeetingSubscriptions) {
    meeting.timer = undefined;
    meeting.pending = false;
    meeting.reading = true;
    const subscribers = [...meeting.subscribers];
    const tokens = [...new Set(subscribers.map(({ token }) => token))];
    if (!tokens.length) {
      meeting.reading = false;
      return;
    }
    try {
      const snapshots = await readSnapshots(this.pool, meetingId, tokens);
      const serialized = new Map<string, string>();
      let projectorFrame: string | undefined;
      const frameGetterBySnapshot = new Map<Snapshot, () => string>();
      const getFrameFor = (snapshot: Snapshot) => {
        let getter = frameGetterBySnapshot.get(snapshot);
        if (!getter) {
          getter = () => {
            if (snapshot.role === 'projector') {
              projectorFrame ??= formatSnapshotFrame(snapshot);
              return projectorFrame;
            }
            const key = `${snapshot.role}:${snapshot.grantId}`;
            let frame = serialized.get(key);
            if (frame === undefined) {
              frame = formatSnapshotFrame(snapshot);
              serialized.set(key, frame);
            }
            return frame;
          };
          frameGetterBySnapshot.set(snapshot, getter);
        }
        return getter;
      };
      for (const subscriber of subscribers) {
        if (!meeting.subscribers.has(subscriber)) continue;
        const snapshot = snapshots.get(subscriber.token) ?? null;
        if (!snapshot) subscriber.receive(null);
        else subscriber.receive(snapshot, getFrameFor(snapshot));
      }
    } catch {
      for (const subscriber of subscribers) {
        if (meeting.subscribers.has(subscriber)) subscriber.disconnect();
      }
    } finally {
      meeting.reading = false;
      if (meeting.pending && meeting.subscribers.size) this.schedule(meetingId, meeting);
    }
  }
}
