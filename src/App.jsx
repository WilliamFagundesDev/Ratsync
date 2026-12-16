import React, { useState, useEffect, useRef, useMemo, useCallback, createRef } from 'react';
import { VideoPlayer } from './components/VideoPlayer';
import { Metronome } from './components/Metronome';
import { Play, Pause, RotateCcw, RefreshCw } from 'lucide-react';
import './index.css';

function intersectTwoRangeLists(listA, listB) {
  const out = [];
  for (const a of listA) {
    for (const b of listB) {
      const start = Math.max(a.start, b.start);
      const end = Math.min(a.end, b.end);
      if (end - start > 0.05) {
        out.push({ start, end });
      }
    }
  }
  return out;
}

function mergeRanges(ranges) {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    if (sorted[i].start <= prev.end + 0.25) {
      prev.end = Math.max(prev.end, sorted[i].end);
    } else {
      merged.push({ ...sorted[i] });
    }
  }
  return merged;
}

function computeCommonBufferedRanges(videoRefs) {
  const activeLists = [];
  for (const ref of videoRefs) {
    if (ref.current && ref.current.hasVideos?.()) {
      activeLists.push(ref.current.getBufferedRanges?.() || []);
    }
  }
  if (activeLists.length === 0) return [];
  let common = activeLists[0];
  for (let i = 1; i < activeLists.length; i++) {
    common = intersectTwoRangeLists(common, activeLists[i]);
    if (common.length === 0) return [];
  }
  return mergeRanges(common);
}

function App() {
  const [isGlobalPlaying, setIsGlobalPlaying] = useState(false);
  const [realTime, setRealTime] = useState(new Date());
  const [showControls, setShowControls] = useState(true);
  const [globalChronometer, setGlobalChronometer] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isAnyCameraBuffering, setIsAnyCameraBuffering] = useState(false);
  const [bufferedRanges, setBufferedRanges] = useState([]);
  const [, setDurationTick] = useState(0);

  const videoRefs = useMemo(() => [createRef(), createRef(), createRef(), createRef()], []);
  const controlsTimeoutRef = useRef(null);
  const isScrubbingRef = useRef(false);
  const latestScrubValueRef = useRef(0);
  const clickCommitTimerRef = useRef(null);
  const seekSessionRef = useRef(0);
  const isSyncingRef = useRef(false);
  const isGlobalPlayingRef = useRef(false);
  const isAdjustingSyncRef = useRef(false);
  const cameraBufferingRef = useRef([false, false, false, false]);

  isGlobalPlayingRef.current = isGlobalPlaying;

  const refreshBufferedRanges = useCallback(() => {
    setBufferedRanges(computeCommonBufferedRanges(videoRefs));
  }, [videoRefs]);

  useEffect(() => {
    const timer = setInterval(() => setRealTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const bufTimer = setInterval(refreshBufferedRanges, 250);
    return () => clearInterval(bufTimer);
  }, [refreshBufferedRanges]);

  useEffect(() => {
    if (!isGlobalPlaying) return undefined;

    const chronoTimer = setInterval(() => {
      if (isScrubbingRef.current || isSyncingRef.current) return;
      let maxTime = 0;
      for (const ref of videoRefs) {
        if (ref.current && ref.current.getCurrentTime) {
          const t = ref.current.getCurrentTime();
          if (t && !isNaN(t) && t > maxTime) {
            maxTime = t;
          }
        }
      }
      if (maxTime > 0) {
        setGlobalChronometer(maxTime);
      }
    }, 100);

    return () => clearInterval(chronoTimer);
  }, [isGlobalPlaying, videoRefs]);

  const commitGlobalSeek = useCallback(
    async (targetTime) => {
      const session = ++seekSessionRef.current;
      const loadedRefs = videoRefs.filter((ref) => ref.current && ref.current.hasVideos?.());
      if (loadedRefs.length === 0) {
        setGlobalChronometer(targetTime);
        return;
      }

      isSyncingRef.current = true;
      setIsSyncing(true);
      cameraBufferingRef.current = [false, false, false, false];
      setIsAnyCameraBuffering(false);

      loadedRefs.forEach((ref) => ref.current.pause?.());

      try {
        await Promise.all(
          loadedRefs.map((ref) =>
            ref.current.seekAndWaitReady ? ref.current.seekAndWaitReady(targetTime) : Promise.resolve()
          )
        );
      } finally {
        if (session === seekSessionRef.current) {
          isSyncingRef.current = false;
          setIsSyncing(false);
          setGlobalChronometer(targetTime);
          refreshBufferedRanges();

          if (isGlobalPlayingRef.current) {
            await Promise.all(
              loadedRefs.map((ref) =>
                ref.current?.play?.().catch((e) => console.log('Erro ao tocar vídeo:', e))
              )
            );
            if (session === seekSessionRef.current && isGlobalPlayingRef.current) {
              const activeTimes = [];
              for (const ref of loadedRefs) {
                const dur = ref.current?.getDuration?.() || 0;
                if (dur > 0 && targetTime >= dur - 0.05) continue;
                const t = ref.current?.getCurrentTime?.();
                if (Number.isFinite(t)) {
                  activeTimes.push({ ref, t, dur });
                }
              }
              if (activeTimes.length > 1) {
                const leaderTime = Math.max(...activeTimes.map((a) => a.t));
                for (const item of activeTimes) {
                  if (leaderTime - item.t > 0.25 && leaderTime < item.dur - 0.5) {
                    item.ref.current?.syncToBufferedTime?.(leaderTime);
                  }
                }
              }
            }
          }
        }
      }
    },
    [videoRefs, refreshBufferedRanges]
  );

  // Release scrub cleanly even if pointer leaves slider element
  useEffect(() => {
    const handlePointerFinish = () => {
      if (!isScrubbingRef.current) return;
      isScrubbingRef.current = false;
      if (clickCommitTimerRef.current) {
        clearTimeout(clickCommitTimerRef.current);
        clickCommitTimerRef.current = null;
      }
      commitGlobalSeek(latestScrubValueRef.current);
    };

    window.addEventListener('pointerup', handlePointerFinish);
    window.addEventListener('pointercancel', handlePointerFinish);
    window.addEventListener('touchend', handlePointerFinish);
    return () => {
      window.removeEventListener('pointerup', handlePointerFinish);
      window.removeEventListener('pointercancel', handlePointerFinish);
      window.removeEventListener('touchend', handlePointerFinish);
    };
  }, [commitGlobalSeek]);

  const handleMouseMove = () => {
    setShowControls(true);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    controlsTimeoutRef.current = setTimeout(() => {
      if (isGlobalPlaying) {
        setShowControls(false);
      }
    }, 3000);
  };

  const handleCameraBuffering = useCallback(
    (index, isWaiting) => {
      cameraBufferingRef.current[index] = isWaiting;
      const anyWaiting = cameraBufferingRef.current.some(Boolean);
      setIsAnyCameraBuffering(anyWaiting);

      if (!isGlobalPlayingRef.current || isSyncingRef.current || isAdjustingSyncRef.current) return;

      const loadedRefs = videoRefs.filter((ref) => ref.current && ref.current.hasVideos?.());
      isAdjustingSyncRef.current = true;
      try {
        if (anyWaiting) {
          loadedRefs.forEach((ref) => ref.current?.pause?.());
        } else {
          loadedRefs.forEach((ref) => {
            ref.current?.play?.().catch((e) => console.log('Erro ao retomar sincronia:', e));
          });
        }
      } finally {
        isAdjustingSyncRef.current = false;
      }
    },
    [videoRefs]
  );

  const handleGlobalPlayPause = async () => {
    const nextPlayState = !isGlobalPlaying;
    const loadedRefs = videoRefs.filter((ref) => ref.current && ref.current.hasVideos?.());

    if (!nextPlayState) {
      seekSessionRef.current++;
      isSyncingRef.current = false;
      setIsSyncing(false);
      isGlobalPlayingRef.current = false;
      setIsGlobalPlaying(false);
      cameraBufferingRef.current = [false, false, false, false];
      setIsAnyCameraBuffering(false);

      let maxTime = globalChronometer;
      loadedRefs.forEach((ref) => {
        ref.current.pause?.();
        const t = ref.current.getCurrentTime?.();
        if (t && !isNaN(t) && t > maxTime) {
          maxTime = t;
        }
      });
      setGlobalChronometer(maxTime);
      return;
    }

    if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch((e) => console.log('Erro fullscreen:', e));
    }

    isGlobalPlayingRef.current = true;
    setIsGlobalPlaying(true);

    const needsBarrier = loadedRefs.some((ref) => {
      const dur = ref.current.getDuration?.() || 0;
      if (dur > 0 && globalChronometer >= dur - 0.05) return false;
      if (!ref.current.isReady?.()) return true;
      const current = ref.current.getCurrentTime?.() || 0;
      return Math.abs(current - globalChronometer) > 0.4;
    });

    if (needsBarrier) {
      await commitGlobalSeek(globalChronometer);
    } else {
      loadedRefs.forEach((ref) => {
        ref.current.play?.().catch((e) => console.log('Erro ao tocar vídeo:', e));
      });
    }
  };

  const handleGlobalRestart = async () => {
    if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch((e) => console.log('Erro fullscreen:', e));
    }

    isGlobalPlayingRef.current = true;
    setIsGlobalPlaying(true);
    setGlobalChronometer(0);
    await commitGlobalSeek(0);
  };

  const handleScrubStart = (e) => {
    isScrubbingRef.current = true;
    latestScrubValueRef.current = Number(e.currentTarget.value);
    if (clickCommitTimerRef.current) {
      clearTimeout(clickCommitTimerRef.current);
      clickCommitTimerRef.current = null;
    }
  };

  const handleGlobalSeekChange = (e) => {
    const time = Number(e.target.value);
    latestScrubValueRef.current = time;
    setGlobalChronometer(time);

    if (!isScrubbingRef.current) {
      if (clickCommitTimerRef.current) clearTimeout(clickCommitTimerRef.current);
      clickCommitTimerRef.current = setTimeout(() => {
        commitGlobalSeek(time);
      }, 80);
    }
  };

  const handleScrubEnd = (e) => {
    if (isScrubbingRef.current) {
      isScrubbingRef.current = false;
      if (clickCommitTimerRef.current) {
        clearTimeout(clickCommitTimerRef.current);
        clickCommitTimerRef.current = null;
      }
      const target = Number(e.currentTarget?.value ?? latestScrubValueRef.current);
      commitGlobalSeek(target);
    }
  };

  const formatTime = (seconds) => {
    const h = Math.floor(seconds / 3600).toString().padStart(2, '0');
    const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    if (h > '00') return `${h}:${m}:${s}`;
    return `${m}:${s}`;
  };

  let maxDuration = 0;
  videoRefs.forEach((ref) => {
    if (ref.current) {
      const dur = typeof ref.current.getDuration === 'function' ? ref.current.getDuration() : ref.current.duration;
      if (dur && !isNaN(dur) && dur > maxDuration) {
        maxDuration = dur;
      }
    }
  });

  const sliderMax = isNaN(maxDuration) || maxDuration === 0 ? 100 : maxDuration;
  const playedPct = Math.max(0, Math.min(100, (globalChronometer / sliderMax) * 100));
  const isPausedMidway = !isGlobalPlaying && globalChronometer > 0.1;

  return (
    <div
      className={`app-container ${!showControls ? 'hide-cursor' : ''}`}
      onMouseMove={handleMouseMove}
      onClick={handleMouseMove}
    >
      <div className="video-grid">
        {[0, 1, 2, 3].map((index) => (
          <VideoPlayer
            key={index}
            title={`Câmera ${index + 1}`}
            ref={videoRefs[index]}
            isGlobalPlaying={isGlobalPlaying}
            showControls={showControls}
            onPlaylistReady={() => {
              setDurationTick((t) => t + 1);
              setTimeout(refreshBufferedRanges, 100);
            }}
            onBufferingChange={(waiting) => handleCameraBuffering(index, waiting)}
          />
        ))}
      </div>

      <div className={`floating-bottom ${showControls ? 'visible' : 'hidden'}`}>
        <div className="global-controls">
          <div className="slider-row">
            <div className="slider-track-wrapper">
              <div className="slider-track-bg" />
              {bufferedRanges.map((seg, idx) => {
                const startPct = Math.max(0, Math.min(100, (seg.start / sliderMax) * 100));
                const endPct = Math.max(startPct, Math.min(100, (seg.end / sliderMax) * 100));
                return (
                  <div
                    key={idx}
                    className="slider-buffer-segment"
                    style={{
                      left: `${startPct}%`,
                      width: `${endPct - startPct}%`,
                    }}
                  />
                );
              })}
              <div className="slider-played-fill" style={{ width: `${playedPct}%` }} />
              <input
                type="range"
                min="0"
                max={sliderMax}
                step="0.1"
                value={Math.min(globalChronometer, sliderMax)}
                className="sync-slider full-width-slider"
                onPointerDown={handleScrubStart}
                onTouchStart={handleScrubStart}
                onChange={handleGlobalSeekChange}
                onPointerUp={handleScrubEnd}
                onTouchEnd={handleScrubEnd}
                onKeyUp={handleScrubEnd}
              />
            </div>
          </div>

          <div className="controls-row">
            <div className="playback-actions">
              <button
                className={`play-btn ${isGlobalPlaying ? 'playing' : ''}`}
                onClick={handleGlobalPlayPause}
              >
                {isGlobalPlaying ? <Pause size={24} /> : <Play size={24} />}
                <span>
                  {isGlobalPlaying ? 'Pausar' : isPausedMidway ? 'Continuar' : 'Tocar Todos'}
                </span>
              </button>

              {isPausedMidway && (
                <button
                  className="restart-btn"
                  onClick={handleGlobalRestart}
                  title="Reiniciar todos os vídeos do início (00:00)"
                >
                  <RotateCcw size={20} />
                  <span>Voltar do Início</span>
                </button>
              )}

              {(isSyncing || isAnyCameraBuffering) && (
                <div className="sync-loading-pill">
                  <RefreshCw size={14} className="spin-animation" />
                  <span>Sincronizando câmeras...</span>
                </div>
              )}
            </div>

            <div className="header-info" style={{ gap: '8px' }}>
              <div className="info-card">
                <span className="info-label">Hora Local</span>
                <span className="info-value">{realTime.toLocaleTimeString()}</span>
              </div>
              <div className="info-card highlight">
                <span className="info-label">Cronômetro</span>
                <span className="info-value">{formatTime(globalChronometer)}</span>
              </div>
            </div>

            <Metronome />
          </div>
        </div>
      </div>
    </div>
  );
}

export default App;
