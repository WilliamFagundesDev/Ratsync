import React, { useRef, useEffect, useState, forwardRef, useImperativeHandle } from 'react';
import { Upload, AlertCircle, RefreshCw, Plus, RefreshCcw, CheckCircle, AlertTriangle } from 'lucide-react';
import { convertToMp4 } from '../services/VideoConverterService';
import { analyzeVideoFile } from '../services/VideoFormatDetector';
import { MpegPsMseController } from '../services/MpegPsMseController';

const extractTimestamp = (filename) => {
  const match = filename.match(/_(\d+)/);
  if (match) {
    return parseInt(match[1], 10);
  }
  return 0;
};

const revokePlaylistUrls = (items) => {
  for (const item of items) {
    if (item?.url) {
      URL.revokeObjectURL(item.url);
    }
  }
};

function waitForNativeSeekReady(videoEl, timeoutMs = 3000) {
  if (!videoEl) return Promise.resolve();
  if (!videoEl.seeking && videoEl.readyState >= 2) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      videoEl.removeEventListener('seeked', check);
      videoEl.removeEventListener('canplay', check);
      videoEl.removeEventListener('loadeddata', check);
      resolve();
    };
    const check = () => {
      if (!videoEl.seeking && videoEl.readyState >= 2) {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    videoEl.addEventListener('seeked', check);
    videoEl.addEventListener('canplay', check);
    videoEl.addEventListener('loadeddata', check);
  });
}

export const VideoPlayer = forwardRef(
  ({ isGlobalPlaying, title, showControls, onPlaylistReady, onBufferingChange }, ref) => {
    const containerRef = useRef(null);
    const internalVideoRef = useRef(null);
    const pendingSeekRef = useRef(null);
    const pendingReadyResolverRef = useRef(null);
    const mseControllerRef = useRef(null);
    const loadedMediaKeyRef = useRef(null);
    const bufferingTimerRef = useRef(null);
    const isGlobalPlayingRef = useRef(isGlobalPlaying);
    const onBufferingChangeRef = useRef(onBufferingChange);
    const playbackStateRef = useRef('playing');
    const playlistRef = useRef([]);

    const [playlist, setPlaylist] = useState([]);
    const [currentIndex, setCurrentIndex] = useState(0);
    const [isLoadingMetadata, setIsLoadingMetadata] = useState(false);
    const [currentTimeOffset, setCurrentTimeOffset] = useState(0);
    const [playbackState, setPlaybackState] = useState('playing'); // 'playing', 'finished', 'error'
    const [isBuffering, setIsBuffering] = useState(false);
    const [retryNonce, setRetryNonce] = useState(0);

    isGlobalPlayingRef.current = isGlobalPlaying;
    onBufferingChangeRef.current = onBufferingChange;
    playbackStateRef.current = playbackState;
    playlistRef.current = playlist;

    const updatePlaybackState = (nextState) => {
      playbackStateRef.current = nextState;
      setPlaybackState(nextState);
    };

    const activeVideo = playlist[currentIndex] || null;
    const totalDuration = playlist.reduce((acc, curr) => acc + (curr.duration || 0), 0);

    const resolvePendingReady = () => {
      if (pendingReadyResolverRef.current) {
        const resolver = pendingReadyResolverRef.current;
        pendingReadyResolverRef.current = null;
        resolver();
      }
    };

    const clearLocalBufferingUi = () => {
      if (bufferingTimerRef.current) {
        clearTimeout(bufferingTimerRef.current);
        bufferingTimerRef.current = null;
      }
      setIsBuffering(false);
    };

    const clearBufferingIndicator = () => {
      clearLocalBufferingUi();
      if (onBufferingChangeRef.current) {
        onBufferingChangeRef.current(false);
      }
    };

    // Cleanup Blob URLs and MSE controller on unmount
    useEffect(() => {
      return () => {
        clearBufferingIndicator();
        resolvePendingReady();
        if (mseControllerRef.current) {
          mseControllerRef.current.destroy({ clearSrc: true });
          mseControllerRef.current = null;
        }
        revokePlaylistUrls(playlistRef.current);
      };
    }, []);

    // Background FFmpeg fallback worker queue (only for rare unsupported formats)
    useEffect(() => {
      const videoToConvertIndex = playlist.findIndex(
        (v) => v.error && !v.isConverted && !v.isConverting && !v.conversionFailed
      );

      if (videoToConvertIndex === -1) return;

      const targetId = playlist[videoToConvertIndex].id;
      const sourceFile = playlist[videoToConvertIndex].file;

      setPlaylist((prev) =>
        prev.map((item) =>
          item.id === targetId ? { ...item, isConverting: true, conversionProgress: 0 } : item
        )
      );

      convertToMp4(sourceFile, (prog) => {
        setPlaylist((prev) =>
          prev.map((item) =>
            item.id === targetId ? { ...item, conversionProgress: prog } : item
          )
        );
      })
        .then((newUrl) => {
          const tempVideo = document.createElement('video');
          tempVideo.preload = 'metadata';
          tempVideo.onloadedmetadata = () => {
            setPlaylist((prev) =>
              prev.map((item) =>
                item.id === targetId
                  ? {
                      ...item,
                      mode: 'converted',
                      url: newUrl,
                      duration: Number.isFinite(tempVideo.duration) ? tempVideo.duration : 0,
                      isConverting: false,
                      isConverted: true,
                      error: false,
                    }
                  : item
              )
            );
            if (onPlaylistReady) onPlaylistReady();
          };
          tempVideo.onerror = () => {
            URL.revokeObjectURL(newUrl);
            setPlaylist((prev) =>
              prev.map((item) =>
                item.id === targetId
                  ? { ...item, isConverting: false, conversionFailed: true }
                  : item
              )
            );
          };
          tempVideo.src = newUrl;
        })
        .catch(() => {
          setPlaylist((prev) =>
            prev.map((item) =>
              item.id === targetId
                ? { ...item, isConverting: false, conversionFailed: true }
                : item
            )
          );
        });
    }, [playlist, onPlaylistReady]);

    // Attach/load media ONLY when active video identity/source/retry changes — never on play/pause!
    useEffect(() => {
      const videoEl = internalVideoRef.current;

      if (!activeVideo || activeVideo.error || activeVideo.conversionFailed || !videoEl) {
        if (mseControllerRef.current) {
          mseControllerRef.current.destroy({ clearSrc: true });
          mseControllerRef.current = null;
        }
        loadedMediaKeyRef.current = null;
        resolvePendingReady();
        return;
      }

      const mediaKey = `${activeVideo.id}:${activeVideo.mode}:${activeVideo.url || ''}:${retryNonce}`;
      if (loadedMediaKeyRef.current === mediaKey) {
        return;
      }
      loadedMediaKeyRef.current = mediaKey;

      clearBufferingIndicator();
      updatePlaybackState('playing');

      if (mseControllerRef.current) {
        mseControllerRef.current.destroy({ clearSrc: false });
        mseControllerRef.current = null;
      }

      if (activeVideo.mode === 'mpeg-ps-mse') {
        const controller = new MpegPsMseController(videoEl, activeVideo.file, activeVideo.probe, {
          onError: (err) => {
            console.error('Erro no streaming MSE:', err);
            clearBufferingIndicator();
            resolvePendingReady();
            updatePlaybackState('error');
          },
        });
        mseControllerRef.current = controller;
        controller.attach();

        const target = pendingSeekRef.current !== null ? pendingSeekRef.current : 0;
        pendingSeekRef.current = null;
        controller.seekTo(target).finally(() => {
          if (mseControllerRef.current !== controller) return;
          resolvePendingReady();
          if (isGlobalPlayingRef.current && videoEl.paused && playbackStateRef.current !== 'finished') {
            videoEl.play().catch(() => {});
          }
        });
      } else if (activeVideo.url) {
        videoEl.src = activeVideo.url;
        videoEl.load();
      }
    }, [
      activeVideo?.id,
      activeVideo?.url,
      activeVideo?.mode,
      activeVideo?.error,
      activeVideo?.conversionFailed,
      retryNonce,
    ]);

    const seekAndWaitReady = async (time) => {
      if (playlist.length === 0) return;

      if (totalDuration > 0 && time >= totalDuration - 0.05) {
        clearBufferingIndicator();
        updatePlaybackState('finished');
        setCurrentTimeOffset(totalDuration);
        if (internalVideoRef.current) {
          internalVideoRef.current.pause();
        }
        return;
      }

      let accumulated = 0;
      let targetIndex = 0;
      let timeInTargetVideo = 0;

      for (let i = 0; i < playlist.length; i++) {
        if (time <= accumulated + playlist[i].duration) {
          targetIndex = i;
          timeInTargetVideo = Math.max(0, time - accumulated);
          break;
        }
        accumulated += playlist[i].duration;
        if (i === playlist.length - 1) {
          targetIndex = i;
          timeInTargetVideo = playlist[i].duration;
        }
      }

      updatePlaybackState('playing');
      setCurrentTimeOffset(time);

      if (targetIndex !== currentIndex) {
        resolvePendingReady();
        const readyPromise = new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (pendingReadyResolverRef.current === wrappedResolve) {
              pendingReadyResolverRef.current = null;
            }
            resolve();
          }, 5000);
          const wrappedResolve = () => {
            clearTimeout(timer);
            resolve();
          };
          pendingReadyResolverRef.current = wrappedResolve;
        });
        pendingSeekRef.current = timeInTargetVideo;
        setCurrentIndex(targetIndex);
        await readyPromise;
        return;
      }

      if (mseControllerRef.current) {
        await mseControllerRef.current.seekTo(timeInTargetVideo);
      } else if (internalVideoRef.current) {
        internalVideoRef.current.currentTime = timeInTargetVideo;
        await waitForNativeSeekReady(internalVideoRef.current, 3000);
      }
    };

    useImperativeHandle(ref, () => ({
      play: async () => {
        if (
          internalVideoRef.current &&
          activeVideo &&
          !activeVideo.error &&
          !activeVideo.conversionFailed &&
          playbackStateRef.current !== 'finished'
        ) {
          return internalVideoRef.current.play();
        }
      },
      pause: () => {
        clearLocalBufferingUi();
        if (internalVideoRef.current) {
          internalVideoRef.current.pause();
        }
      },
      restart: () => seekAndWaitReady(0),
      seekAndWaitReady,
      syncToBufferedTime: (time) => {
        const videoEl = internalVideoRef.current;
        if (!videoEl || playlist.length === 0 || playbackStateRef.current === 'finished') return;
        let accumulated = 0;
        let targetIndex = 0;
        let timeInTargetVideo = 0;
        for (let i = 0; i < playlist.length; i++) {
          if (time <= accumulated + playlist[i].duration) {
            targetIndex = i;
            timeInTargetVideo = Math.max(0, time - accumulated);
            break;
          }
          accumulated += playlist[i].duration;
          if (i === playlist.length - 1) return;
        }
        if (targetIndex !== currentIndex) return;
        for (let i = 0; i < videoEl.buffered.length; i++) {
          if (
            timeInTargetVideo >= videoEl.buffered.start(i) &&
            timeInTargetVideo <= videoEl.buffered.end(i) - 0.05
          ) {
            videoEl.currentTime = timeInTargetVideo;
            break;
          }
        }
      },
      setCurrentTime: (time) => seekAndWaitReady(time),
      getDuration: () => totalDuration,
      getCurrentTime: () => {
        if (internalVideoRef.current && playlist.length > 0) {
          let accumulated = 0;
          for (let i = 0; i < currentIndex; i++) {
            accumulated += playlist[i].duration;
          }
          return accumulated + (internalVideoRef.current.currentTime || 0);
        }
        return 0;
      },
      getBufferedRanges: () => {
        const videoEl = internalVideoRef.current;
        if (!videoEl || playlist.length === 0) return [];
        let accumulated = 0;
        for (let i = 0; i < currentIndex; i++) {
          accumulated += playlist[i].duration;
        }
        const ranges = [];
        const buffered = videoEl.buffered;
        for (let i = 0; i < buffered.length; i++) {
          ranges.push({
            start: accumulated + buffered.start(i),
            end: accumulated + buffered.end(i),
          });
        }
        return ranges;
      },
      isReady: () => {
        if (playlist.length === 0 || playbackStateRef.current === 'finished') return true;
        if (!activeVideo || activeVideo.error || activeVideo.conversionFailed) return false;
        return Boolean(internalVideoRef.current && internalVideoRef.current.readyState >= 2);
      },
      hasVideos: () => playlist.length > 0,
    }));

    const handleLoadedMetadata = () => {
      if (!internalVideoRef.current) return;

      if (activeVideo && activeVideo.duration === 0) {
        const dur = internalVideoRef.current.duration;
        if (Number.isFinite(dur) && dur > 0) {
          setPlaylist((prev) =>
            prev.map((item, idx) => (idx === currentIndex ? { ...item, duration: dur } : item))
          );
        }
      }

      if (activeVideo?.mode !== 'mpeg-ps-mse') {
        if (pendingSeekRef.current !== null) {
          internalVideoRef.current.currentTime = pendingSeekRef.current;
          pendingSeekRef.current = null;
        }
        waitForNativeSeekReady(internalVideoRef.current, 3000).then(() => {
          resolvePendingReady();
          if (isGlobalPlayingRef.current && internalVideoRef.current?.paused) {
            internalVideoRef.current.play().catch(() => {});
          }
        });
        return;
      }

      if (isGlobalPlayingRef.current && internalVideoRef.current.paused) {
        internalVideoRef.current.play().catch(() => {});
      }
    };

    const handleTimeUpdate = () => {
      if (internalVideoRef.current) {
        let accumulated = 0;
        for (let i = 0; i < currentIndex; i++) {
          accumulated += playlist[i].duration;
        }
        setCurrentTimeOffset(accumulated + internalVideoRef.current.currentTime);
      }
    };

    const handleEnded = () => {
      clearBufferingIndicator();
      if (currentIndex < playlist.length - 1) {
        pendingSeekRef.current = null;
        updatePlaybackState('playing');
        setCurrentIndex((prev) => prev + 1);
      } else {
        updatePlaybackState('finished');
      }
    };

    const handleVideoError = (e) => {
      const videoEl = internalVideoRef.current;
      if (!videoEl?.getAttribute('src')) return;
      if (mseControllerRef.current?.isSeeking) return;
      console.error('Erro no player nativo', e);
      clearBufferingIndicator();
      resolvePendingReady();
      updatePlaybackState('error');
    };

    const handleWaiting = () => {
      if (!isGlobalPlayingRef.current || internalVideoRef.current?.paused) return;
      if (onBufferingChangeRef.current) {
        onBufferingChangeRef.current(true);
      }
      if (bufferingTimerRef.current) return;
      bufferingTimerRef.current = setTimeout(() => {
        if (isGlobalPlayingRef.current && internalVideoRef.current && !internalVideoRef.current.paused) {
          setIsBuffering(true);
        }
      }, 400);
    };

    const handlePlaying = () => {
      clearBufferingIndicator();
      setPlaybackState('playing');
    };

    const handleRetry = () => {
      if (internalVideoRef.current) {
        pendingSeekRef.current = internalVideoRef.current.currentTime || 0;
      }
      loadedMediaKeyRef.current = null;
      setPlaybackState('playing');
      setRetryNonce((n) => n + 1);
    };

    const handleFiles = async (files, replace = false) => {
      if (!files || files.length === 0) return;
      setIsLoadingMetadata(true);

      try {
        const newItems = await Promise.all(Array.from(files).map((file) => analyzeVideoFile(file)));

        if (replace) {
          if (mseControllerRef.current) {
            mseControllerRef.current.destroy({ clearSrc: true });
            mseControllerRef.current = null;
          }
          loadedMediaKeyRef.current = null;
          revokePlaylistUrls(playlistRef.current);
        }

        const combined = replace ? newItems : [...playlistRef.current, ...newItems];

        combined.sort((a, b) => {
          const timeA = extractTimestamp(a.name);
          const timeB = extractTimestamp(b.name);
          if (timeA > 0 && timeB > 0) {
            return timeA - timeB;
          }
          return 0;
        });

        setPlaylist(combined);
        if (replace || playlistRef.current.length === 0) {
          setCurrentIndex(0);
          setCurrentTimeOffset(0);
        }
        setPlaybackState('playing');
        clearBufferingIndicator();
        if (onPlaylistReady) onPlaylistReady();
      } finally {
        setIsLoadingMetadata(false);
      }
    };

    const formatTime = (timeInSeconds) => {
      if (!Number.isFinite(timeInSeconds) || timeInSeconds < 0) return '00:00';
      const h = Math.floor(timeInSeconds / 3600).toString().padStart(2, '0');
      const m = Math.floor((timeInSeconds % 3600) / 60).toString().padStart(2, '0');
      const s = Math.floor(timeInSeconds % 60).toString().padStart(2, '0');
      if (h > '00') return `${h}:${m}:${s}`;
      return `${m}:${s}`;
    };

    return (
      <div className="video-card" ref={containerRef}>
        {showControls && (
          <div className="video-card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3>{title}</h3>
            {playlist.length > 0 && !isLoadingMetadata && (
              <div style={{ display: 'flex', gap: '12px' }}>
                <label className="header-action-btn" title="Adicionar mais vídeos">
                  <Plus size={14} />
                  <span>Adicionar</span>
                  <input
                    type="file"
                    multiple
                    accept="video/*"
                    onChange={(e) => {
                      handleFiles(e.target.files, false);
                      e.target.value = '';
                    }}
                    style={{ display: 'none' }}
                  />
                </label>
                <label className="header-action-btn" title="Substituir todos os vídeos">
                  <RefreshCcw size={14} />
                  <span>Substituir</span>
                  <input
                    type="file"
                    multiple
                    accept="video/*"
                    onChange={(e) => {
                      handleFiles(e.target.files, true);
                      e.target.value = '';
                    }}
                    style={{ display: 'none' }}
                  />
                </label>
              </div>
            )}
          </div>
        )}

        {!activeVideo && !isLoadingMetadata ? (
          <label className="upload-placeholder">
            <Upload size={48} color="#8E8E93" />
            <span>Selecionar Vídeo(s)</span>
            <input
              type="file"
              multiple
              accept="video/*"
              onChange={(e) => {
                handleFiles(e.target.files, false);
                e.target.value = '';
              }}
              style={{ display: 'none' }}
            />
          </label>
        ) : isLoadingMetadata ? (
          <div className="upload-placeholder" style={{ background: '#111' }}>
            <RefreshCw size={48} color="#3B82F6" className="spin-animation" />
            <span style={{ color: '#F8FAFC', fontSize: '16px', fontWeight: '600', marginTop: '16px' }}>
              Analisando Vídeos...
            </span>
            <span style={{ fontSize: '12px', color: '#94A3B8', textAlign: 'center', padding: '0 16px' }}>
              Preparando streaming instantâneo sem conversão pesada.
            </span>
          </div>
        ) : activeVideo && activeVideo.error && !activeVideo.conversionFailed ? (
          <div className="upload-placeholder" style={{ background: '#111' }}>
            <RefreshCw size={48} color="#3B82F6" className="spin-animation" />
            <span style={{ color: '#F8FAFC', fontSize: '16px', fontWeight: '600' }}>
              {activeVideo.isConverting ? 'Adaptando Formato...' : 'Aguardando na Fila...'}
            </span>
            <span style={{ fontSize: '12px', color: '#94A3B8', textAlign: 'center', padding: '0 16px' }}>
              {activeVideo.isConverting
                ? 'Processando em segundo plano sem travar a interface.'
                : 'Este formato alternativo será adaptado automaticamente na fila.'}
            </span>

            {activeVideo.isConverting && (
              <>
                <div className="progress-container">
                  <div
                    className="progress-bar-fill"
                    style={{ width: `${Math.round((activeVideo.conversionProgress || 0) * 100)}%` }}
                  ></div>
                </div>
                <span style={{ fontSize: '14px', color: '#3B82F6', fontWeight: 'bold' }}>
                  {Math.round((activeVideo.conversionProgress || 0) * 100)}% Concluído
                </span>
              </>
            )}
          </div>
        ) : activeVideo && activeVideo.conversionFailed ? (
          <div className="upload-placeholder" style={{ background: 'rgba(239, 68, 68, 0.2)' }}>
            <AlertCircle size={48} color="#EF4444" />
            <span style={{ color: '#EF4444' }}>Erro de Conversão</span>
            <span style={{ fontSize: '12px', textAlign: 'center', padding: '0 16px' }}>
              O sistema falhou ao tentar adaptar o formato deste arquivo.
            </span>
          </div>
        ) : (
          <div className="video-wrapper">
            <video
              ref={internalVideoRef}
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={handleTimeUpdate}
              onEnded={handleEnded}
              onError={handleVideoError}
              onWaiting={handleWaiting}
              onPlaying={handlePlaying}
              onCanPlay={clearBufferingIndicator}
              onSeeked={clearBufferingIndicator}
              onPause={clearLocalBufferingUi}
              className="video-element"
              muted
              playsInline
            />

            {playbackState === 'finished' && (
              <div
                style={{
                  background: 'rgba(0,0,0,0.7)',
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 5,
                }}
              >
                <div style={{ padding: '16px', background: 'rgba(16, 185, 129, 0.2)', borderRadius: '50%', marginBottom: '12px' }}>
                  <CheckCircle size={48} color="#10B981" />
                </div>
                <span style={{ color: '#10B981', fontSize: '20px', fontWeight: 'bold' }}>Finalizado</span>
                <span style={{ fontSize: '14px', color: '#E2E8F0', textAlign: 'center', marginTop: '8px' }}>
                  A reprodução de todos os vídeos foi concluída.
                </span>
              </div>
            )}

            {isBuffering && playbackState === 'playing' && (
              <div className="buffering-badge">
                <RefreshCw size={14} className="spin-animation" />
                <span>Carregando trecho...</span>
              </div>
            )}

            {playbackState === 'error' && (
              <div
                style={{
                  background: 'rgba(0,0,0,0.75)',
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 6,
                  gap: '10px',
                }}
              >
                <div style={{ padding: '16px', background: 'rgba(245, 158, 11, 0.2)', borderRadius: '50%' }}>
                  <AlertTriangle size={48} color="#FBBF24" />
                </div>
                <span style={{ color: '#FBBF24', fontSize: '20px', fontWeight: 'bold' }}>Erro na Reprodução</span>
                <span style={{ fontSize: '14px', color: '#E2E8F0', textAlign: 'center', maxWidth: '280px' }}>
                  Ocorreu uma falha ao decodificar este trecho.
                </span>
                <button type="button" className="retry-btn" onClick={handleRetry}>
                  <RefreshCw size={14} />
                  <span>Tentar Novamente</span>
                </button>
              </div>
            )}

            {showControls && (
              <div className="video-timer-badge" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
                <span>
                  {formatTime(currentTimeOffset)} / {formatTime(totalDuration)}
                </span>
                {playlist.length > 1 && (
                  <span style={{ fontSize: '10px', color: '#A1A1AA' }}>
                    Vídeo {currentIndex + 1} de {playlist.length}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {showControls && playlist.length > 0 && (
          <div className="playlist-overlay-ui">
            <div className="playlist-ui-title">Fila de Vídeos</div>
            <div className="playlist-ui-list">
              {playlist.map((vid, idx) => (
                <div key={vid.id || idx} className={`playlist-ui-item ${idx === currentIndex ? 'active' : ''}`}>
                  <div className="playlist-ui-info">
                    <span className="playlist-ui-name">{vid.name}</span>
                    {vid.isConverting ? (
                      <span className="playlist-ui-status converting">
                        Adaptando {Math.round((vid.conversionProgress || 0) * 100)}%
                      </span>
                    ) : vid.conversionFailed ? (
                      <span className="playlist-ui-status error">Erro</span>
                    ) : vid.error ? (
                      <span className="playlist-ui-status queued">Na fila</span>
                    ) : idx === currentIndex ? (
                      <span className="playlist-ui-status playing">Tocando agora</span>
                    ) : (
                      <span className="playlist-ui-status ready">{formatTime(vid.duration)}</span>
                    )}
                  </div>
                  {vid.isConverting && (
                    <div className="playlist-ui-progress-mini">
                      <div
                        className="playlist-ui-progress-fill"
                        style={{ width: `${(vid.conversionProgress || 0) * 100}%` }}
                      ></div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }
);

VideoPlayer.displayName = 'VideoPlayer';
