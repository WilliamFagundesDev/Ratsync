import {
  MpegPsDemuxer,
  PTS_ROLLOVER,
  TIMESCALE,
  findByteOffsetForPts,
} from './MpegPsDemuxer';
import { createInitSegment, createMediaSegment } from './Fmp4Muxer';

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB slices
const BUFFER_AHEAD_SEC = 22;
const BACK_BUFFER_KEEP_SEC = 15;
const DEFAULT_FRAME_DURATION = 7500; // ~12 fps in 90 kHz ticks

function clampDuration(delta) {
  if (!Number.isFinite(delta) || delta <= 0) return DEFAULT_FRAME_DURATION;
  return Math.max(1500, Math.min(90000, delta));
}

function isTimeBuffered(buffered, timeSec) {
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (timeSec >= start && timeSec <= Math.max(start, end - 0.05)) {
      return true;
    }
  }
  return false;
}

function clampToNearestBufferedRange(buffered, timeSec) {
  if (!buffered || buffered.length === 0) return timeSec;

  let bestRange = { start: buffered.start(0), end: buffered.end(0) };
  let bestDist = Infinity;

  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (timeSec >= start && timeSec <= end) {
      bestRange = { start, end };
      bestDist = 0;
      break;
    }
    const dist = timeSec < start ? start - timeSec : timeSec - end;
    if (dist < bestDist) {
      bestDist = dist;
      bestRange = { start, end };
    }
  }

  const safeStart = Math.min(bestRange.end, bestRange.start + 0.01);
  const safeEnd = Math.max(safeStart, bestRange.end - 0.05);
  return Math.max(safeStart, Math.min(timeSec, safeEnd));
}

function getBufferedAhead(buffered, currentTime) {
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (currentTime >= start - 0.5 && currentTime <= end + 0.1) {
      return Math.max(0, end - currentTime);
    }
  }
  return 0;
}

export class MpegPsMseController {
  constructor(videoElement, file, probe, { onError } = {}) {
    this.video = videoElement;
    this.file = file;
    this.probe = probe;
    this.onError = onError;

    this.destroyed = false;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.objectUrl = null;

    this.demuxer = new MpegPsDemuxer();
    this.fileOffset = 0;
    this.eosReached = false;
    this.endOfStreamSignaled = false;
    this.sequenceNumber = 1;
    this.pendingFrames = [];
    this.seenKeyframe = false;
    this.lastFrameDuration = DEFAULT_FRAME_DURATION;

    this.opQueue = [];
    this.isProcessingOp = false;
    this.isPumping = false;
    this.activePumpId = 0;
    this.seekGen = 0;
    this.isSeeking = false;
    this.activeSeekTarget = null;
    this.internalSeeking = false;
    this.pendingSeekTime = null;
    this.pendingSeekWaiters = [];
    this.recoveryAttempts = 0;
    this.videoListenersAttached = false;

    this._onSourceOpen = this._handleSourceOpen.bind(this);
    this._onUpdateEnd = this._handleUpdateEnd.bind(this);
    this._onBufferError = this._handleBufferError.bind(this);
    this._onTimeUpdate = () => this._pump();
    this._onWaiting = () => this._pump();
    this._onSeeking = this._handleVideoSeeking.bind(this);
  }

  attach() {
    if (this.destroyed) return;
    if (!this.videoListenersAttached) {
      this.video.addEventListener('timeupdate', this._onTimeUpdate);
      this.video.addEventListener('waiting', this._onWaiting);
      this.video.addEventListener('seeking', this._onSeeking);
      this.videoListenersAttached = true;
    }
    this._initMediaSource();
  }

  _initMediaSource() {
    if (this.destroyed) return;
    this._teardownMediaSource();

    this.demuxer.reset();
    this.fileOffset = 0;
    this.eosReached = false;
    this.endOfStreamSignaled = false;
    this.sequenceNumber = 1;
    this.pendingFrames = [];
    this.seenKeyframe = false;
    this.opQueue = [];
    this.isProcessingOp = false;
    this.isPumping = false;

    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.mediaSource.addEventListener('sourceopen', this._onSourceOpen);
    this.video.src = this.objectUrl;
  }

  _teardownMediaSource() {
    if (this.sourceBuffer) {
      this.sourceBuffer.removeEventListener('updateend', this._onUpdateEnd);
      this.sourceBuffer.removeEventListener('error', this._onBufferError);
      this.sourceBuffer = null;
    }

    if (this.mediaSource) {
      this.mediaSource.removeEventListener('sourceopen', this._onSourceOpen);
      if (this.mediaSource.readyState === 'open') {
        try {
          this.mediaSource.endOfStream();
        } catch {
          // Ignore
        }
      }
      this.mediaSource = null;
    }

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  async _handleSourceOpen() {
    if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
    try {
      const initGen = this.seekGen;
      this.mediaSource.duration = this.probe.duration;
      const mime = `video/mp4; codecs="${this.probe.spsInfo.codecString}"`;
      this.sourceBuffer = this.mediaSource.addSourceBuffer(mime);
      this.sourceBuffer.addEventListener('updateend', this._onUpdateEnd);
      this.sourceBuffer.addEventListener('error', this._onBufferError);

      const initSegment = createInitSegment({
        width: this.probe.spsInfo.width,
        height: this.probe.spsInfo.height,
        sps: this.probe.sps,
        pps: this.probe.pps,
        timescale: TIMESCALE,
      });

      this._enqueueOp({ type: 'append', data: initSegment, gen: initGen });
      await this._waitForQueueDrain(initGen);
      if (this.destroyed || initGen !== this.seekGen) {
        const waiters = this.pendingSeekWaiters.splice(0);
        waiters.forEach((resolve) => resolve());
        return;
      }

      if (this.pendingSeekTime !== null) {
        const target = this.pendingSeekTime;
        const waiters = this.pendingSeekWaiters.splice(0);
        this.pendingSeekTime = null;
        try {
          if (target <= 0.05) {
            await this._pump();
            await this._waitForQueueDrain(initGen);
            await this._waitForFrameReady(initGen);
          } else {
            await this.seekTo(target);
          }
        } finally {
          waiters.forEach((resolve) => resolve());
        }
      } else {
        this._pump();
      }
    } catch (err) {
      const waiters = this.pendingSeekWaiters.splice(0);
      waiters.forEach((resolve) => resolve());
      if (this.onError) this.onError(err);
    }
  }

  _handleBufferError(err) {
    if (this.destroyed) return;
    if (!this.isSeeking && this.onError) {
      this.onError(err);
    }
  }

  _maybeEndOfStream() {
    if (
      this.eosReached &&
      !this.endOfStreamSignaled &&
      !this.isProcessingOp &&
      this.opQueue.length === 0 &&
      !this.sourceBuffer?.updating &&
      this.mediaSource?.readyState === 'open'
    ) {
      try {
        this.mediaSource.endOfStream();
        this.endOfStreamSignaled = true;
      } catch {
        // Ignore if MediaSource already closed or updating
      }
    }
  }

  _handleUpdateEnd() {
    this.isProcessingOp = false;
    this._processNextOp();
    if (!this.isProcessingOp && this.opQueue.length === 0) {
      if (this.eosReached) {
        this._maybeEndOfStream();
      } else if (!this.isSeeking) {
        this._pump();
      }
    }
  }

  _enqueueOp(op) {
    this.opQueue.push(op);
    this._processNextOp();
  }

  _processNextOp() {
    if (this.destroyed || this.isProcessingOp || !this.sourceBuffer) return;
    if (this.sourceBuffer.updating || this.mediaSource?.readyState !== 'open') return;

    while (this.opQueue.length > 0) {
      const next = this.opQueue.shift();
      if (next.gen !== this.seekGen) continue;

      this.isProcessingOp = true;
      try {
        if (next.type === 'append') {
          this.sourceBuffer.appendBuffer(next.data);
        } else if (next.type === 'remove') {
          this.sourceBuffer.remove(next.start, next.end);
        }
        return;
      } catch (err) {
        this.isProcessingOp = false;
        if (err && err.name === 'QuotaExceededError' && next.type === 'append' && !next.retried) {
          const refTime = this._getReferenceTime();
          const evictEnd = Math.max(0, refTime - 5);
          if (evictEnd > 0.5) {
            next.retried = true;
            this.opQueue.unshift(next);
            this.opQueue.unshift({ type: 'remove', start: 0, end: evictEnd, gen: next.gen });
            this._processNextOp();
            return;
          }
        }
        this._lastOpError = err;
        if (!this.isSeeking && this.onError) {
          this.onError(err);
        }
        return;
      }
    }
  }

  _getReferenceTime() {
    if (this.activeSeekTarget !== null) return this.activeSeekTarget;
    return this.video?.currentTime || 0;
  }

  _maybeEvictBackBuffer(gen) {
    if (this.isSeeking || !this.sourceBuffer || this.sourceBuffer.updating || this.opQueue.length > 2) return;
    const currentTime = this._getReferenceTime();
    if (currentTime <= BACK_BUFFER_KEEP_SEC + 5) return;

    const buffered = this.video.buffered;
    if (buffered.length > 0 && buffered.start(0) < currentTime - BACK_BUFFER_KEEP_SEC - 5) {
      const removeEnd = currentTime - BACK_BUFFER_KEEP_SEC;
      if (removeEnd > buffered.start(0) + 1) {
        this._enqueueOp({ type: 'remove', start: 0, end: removeEnd, gen });
      }
    }
  }

  _flushGops(flushAll, gen) {
    if (this.pendingFrames.length === 0) return;

    let gopStart = 0;
    for (let i = 1; i < this.pendingFrames.length; i++) {
      if (this.pendingFrames[i].isKeyframe) {
        const gopFrames = this.pendingFrames.slice(gopStart, i);
        const nextFirstPts = this.pendingFrames[i].pts;
        this._emitGopSegment(gopFrames, nextFirstPts, gen);
        gopStart = i;
      }
    }

    if (flushAll) {
      const remaining = this.pendingFrames.slice(gopStart);
      if (remaining.length > 0) {
        this._emitGopSegment(remaining, null, gen);
      }
      this.pendingFrames = [];
    } else if (gopStart > 0) {
      this.pendingFrames = this.pendingFrames.slice(gopStart);
    }
  }

  _emitGopSegment(gopFrames, nextPtsAfterGop, gen) {
    if (gopFrames.length === 0) return;

    const samples = [];
    for (let i = 0; i < gopFrames.length; i++) {
      let dur;
      if (i + 1 < gopFrames.length) {
        const delta = (gopFrames[i + 1].pts - gopFrames[i].pts + PTS_ROLLOVER) % PTS_ROLLOVER;
        dur = clampDuration(delta);
      } else if (nextPtsAfterGop !== null) {
        const delta = (nextPtsAfterGop - gopFrames[i].pts + PTS_ROLLOVER) % PTS_ROLLOVER;
        dur = clampDuration(delta);
      } else {
        dur = this.lastFrameDuration;
      }
      this.lastFrameDuration = dur;
      samples.push({
        data: gopFrames[i].data,
        duration: dur,
        isKeyframe: gopFrames[i].isKeyframe,
      });
    }

    const baseDecodeTime = (gopFrames[0].pts - this.probe.firstPts + PTS_ROLLOVER) % PTS_ROLLOVER;
    const segment = createMediaSegment({
      sequenceNumber: this.sequenceNumber++,
      baseDecodeTime,
      samples,
    });

    this._enqueueOp({ type: 'append', data: segment, gen });
  }

  async _pump() {
    if (this.destroyed || this.isPumping || !this.sourceBuffer) return;
    if (this.mediaSource?.readyState !== 'open' || this.eosReached) return;
    if (this.opQueue.length > 6) return;

    const ahead = getBufferedAhead(this.video.buffered, this._getReferenceTime());
    if (ahead >= BUFFER_AHEAD_SEC) return;

    this.isPumping = true;
    const pumpId = ++this.activePumpId;
    const gen = this.seekGen;

    try {
      this._maybeEvictBackBuffer(gen);

      while (
        !this.destroyed &&
        gen === this.seekGen &&
        !this.eosReached &&
        this.opQueue.length <= 6
      ) {
        const bufferedAhead = getBufferedAhead(this.video.buffered, this._getReferenceTime());
        if (bufferedAhead >= BUFFER_AHEAD_SEC) break;

        if (this.fileOffset >= this.file.size) {
          this.eosReached = true;
          this._flushGops(true, gen);
          break;
        }

        const end = Math.min(this.file.size, this.fileOffset + CHUNK_SIZE);
        const isEof = end >= this.file.size;
        const arrayBuffer = await this.file.slice(this.fileOffset, end).arrayBuffer();

        if (this.destroyed || gen !== this.seekGen) break;

        this.fileOffset = end;
        const { frames } = this.demuxer.push(new Uint8Array(arrayBuffer), isEof);

        for (const frame of frames) {
          if (!this.seenKeyframe) {
            if (!frame.isKeyframe) continue;
            this.seenKeyframe = true;
          }
          this.pendingFrames.push(frame);
        }

        if (isEof) {
          this.eosReached = true;
          this._flushGops(true, gen);
          break;
        } else {
          this._flushGops(false, gen);
          if (this.opQueue.length >= 4) break;
        }
      }
    } catch (err) {
      if (!this.destroyed && !this.isSeeking && this.onError) {
        this.onError(err);
      }
    } finally {
      if (this.activePumpId === pumpId) {
        this.isPumping = false;
      }
      this._maybeEndOfStream();
    }
  }

  _waitForQueueDrain(gen) {
    return new Promise((resolve) => {
      const check = () => {
        if (this.destroyed || gen !== this.seekGen) {
          resolve();
          return;
        }
        if (!this.isProcessingOp && this.opQueue.length === 0 && !this.sourceBuffer?.updating) {
          resolve();
          return;
        }
        setTimeout(check, 15);
      };
      check();
    });
  }

  _waitForFrameReady(gen, timeoutMs = 4000) {
    if (this.destroyed || gen !== this.seekGen || !this.video) {
      return Promise.resolve();
    }
    if (!this.video.seeking && this.video.readyState >= 3) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(minReadyTimer);
        this.video?.removeEventListener('canplay', checkReady);
        this.video?.removeEventListener('canplaythrough', checkReady);
        this.video?.removeEventListener('seeked', checkReady);
        this.video?.removeEventListener('loadeddata', checkReady);
        resolve();
      };

      const checkReady = () => {
        if (this.destroyed || gen !== this.seekGen) {
          done();
          return;
        }
        if (!this.video.seeking && this.video.readyState >= 3) {
          done();
        }
      };

      const minReadyTimer = setTimeout(() => {
        if (!this.destroyed && gen === this.seekGen && !this.video?.seeking && this.video?.readyState >= 2) {
          done();
        }
      }, 1200);

      const timer = setTimeout(done, timeoutMs);
      this.video.addEventListener('canplay', checkReady);
      this.video.addEventListener('canplaythrough', checkReady);
      this.video.addEventListener('seeked', checkReady);
      this.video.addEventListener('loadeddata', checkReady);
    });
  }

  async _handleVideoSeeking() {
    if (this.destroyed || this.internalSeeking || !this.sourceBuffer) return;
    const target = this.video.currentTime;
    if (!isTimeBuffered(this.video.buffered, target)) {
      await this.seekTo(target);
    }
  }

  getBufferedRanges() {
    const ranges = [];
    if (!this.video || this.destroyed) return ranges;
    const buffered = this.video.buffered;
    for (let i = 0; i < buffered.length; i++) {
      ranges.push({ start: buffered.start(i), end: buffered.end(i) });
    }
    return ranges;
  }

  async _recoverAt(targetTime) {
    if (this.destroyed) return;
    this.pendingSeekTime = targetTime;
    return new Promise((resolve) => {
      this.pendingSeekWaiters.push(resolve);
      this._initMediaSource();
    });
  }

  /**
   * Seeks immediately to any timestamp in the file, using O(log N) binary search
   * whenever the target time is outside the currently buffered range, and waits
   * until a video frame is decoded and ready (readyState >= 2).
   * @param {number} timeSec
   * @param {boolean} isRecovery
   */
  async seekTo(timeSec, isRecovery = false) {
    if (this.destroyed) return;
    const clamped = Math.max(0, Math.min(timeSec, Math.max(0, this.probe.duration - 0.1)));

    if (!this.mediaSource || this.mediaSource.readyState === 'closed') {
      if (!isRecovery && this.recoveryAttempts < 1) {
        this.recoveryAttempts++;
        await this._recoverAt(clamped);
        return;
      }
      return;
    }

    if (!this.sourceBuffer || this.mediaSource.readyState !== 'open') {
      if (this.mediaSource.readyState === 'ended') {
        try {
          if (this.sourceBuffer?.updating) this.sourceBuffer.abort();
        } catch {
          // Proceed
        }
      }
      if (!this.sourceBuffer) {
        this.pendingSeekTime = clamped;
        return new Promise((resolve) => {
          this.pendingSeekWaiters.push(resolve);
        });
      }
    }

    if (isTimeBuffered(this.video.buffered, clamped)) {
      const gen = this.seekGen;
      const safeTime = clampToNearestBufferedRange(this.video.buffered, clamped);
      this.internalSeeking = true;
      this.video.currentTime = safeTime;
      this.internalSeeking = false;
      this._pump();
      await this._waitForFrameReady(gen);
      return;
    }

    const gen = ++this.seekGen;
    this.isSeeking = true;
    this.activeSeekTarget = clamped;
    this.isPumping = false;
    this.opQueue = [];
    this.pendingFrames = [];
    this.seenKeyframe = false;
    this.eosReached = false;
    this.endOfStreamSignaled = false;
    this._lastOpError = null;
    this.demuxer.reset();

    let needsRecovery = false;

    try {
      try {
        if (this.sourceBuffer.updating) {
          this.sourceBuffer.abort();
        }
      } catch {
        // Ignore abort errors if MediaSource is transitioning
      }

      await this._waitForQueueDrain(gen);
      if (this.destroyed || gen !== this.seekGen) return;

      const buffered = this.video.buffered;
      if (buffered.length > 0) {
        const removeStart = buffered.start(0);
        const removeEnd = buffered.end(buffered.length - 1);
        if (removeEnd > removeStart) {
          this._enqueueOp({ type: 'remove', start: removeStart, end: removeEnd + 0.1, gen });
          await this._waitForQueueDrain(gen);
          if (this.destroyed || gen !== this.seekGen) return;
        }
      }

      const targetRelPts = Math.floor(clamped * TIMESCALE);
      const offset = await findByteOffsetForPts(
        this.file,
        targetRelPts,
        this.probe.firstPts,
        this.probe.fileSize
      );
      if (this.destroyed || gen !== this.seekGen) return;

      this.fileOffset = offset;

      for (let safety = 0; safety < 20 && !this.destroyed && gen === this.seekGen && !this.eosReached; safety++) {
        if (this.mediaSource?.readyState !== 'open') {
          needsRecovery = true;
          break;
        }
        const prevOffset = this.fileOffset;
        await this._pump();
        await this._waitForQueueDrain(gen);
        if (this._lastOpError) {
          needsRecovery = true;
          break;
        }
        if (isTimeBuffered(this.video.buffered, clamped)) break;
        if (this.video.buffered.length > 0) {
          const end = this.video.buffered.end(this.video.buffered.length - 1);
          if (end >= clamped + 1) break;
        }
        if (this.fileOffset === prevOffset) break;
      }

      if (this.destroyed || gen !== this.seekGen) return;

      if (needsRecovery || this.mediaSource?.readyState === 'closed') {
        if (!isRecovery && this.recoveryAttempts < 1) {
          this.recoveryAttempts++;
          this.isSeeking = false;
          this.activeSeekTarget = null;
          await this._recoverAt(clamped);
          return;
        }
        if (this._lastOpError && this.onError) {
          this.onError(this._lastOpError);
        }
        return;
      }

      const finalTime = clampToNearestBufferedRange(this.video.buffered, clamped);
      this.activeSeekTarget = finalTime;
      this.internalSeeking = true;
      this.video.currentTime = finalTime;
      this.internalSeeking = false;

      await this._waitForFrameReady(gen);
      this.recoveryAttempts = 0;
    } finally {
      if (gen === this.seekGen) {
        this.isSeeking = false;
        this.activeSeekTarget = null;
        if (this.mediaSource?.readyState === 'open') {
          this._pump();
        }
      }
    }
  }

  destroy({ clearSrc = false } = {}) {
    this.destroyed = true;
    this.seekGen++;
    this.opQueue = [];
    this.pendingFrames = [];
    const waiters = this.pendingSeekWaiters.splice(0);
    waiters.forEach((resolve) => resolve());

    if (this.video) {
      if (this.videoListenersAttached) {
        this.video.removeEventListener('timeupdate', this._onTimeUpdate);
        this.video.removeEventListener('waiting', this._onWaiting);
        this.video.removeEventListener('seeking', this._onSeeking);
        this.videoListenersAttached = false;
      }
      if (clearSrc) {
        this.video.removeAttribute('src');
      }
    }

    this._teardownMediaSource();
  }
}
