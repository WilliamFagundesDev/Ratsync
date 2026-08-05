import React, { useRef, useEffect, useState, forwardRef, useImperativeHandle } from 'react';
import { Upload, AlertCircle, RefreshCw, Plus, RefreshCcw, CheckCircle, AlertTriangle } from 'lucide-react';
import { convertToMp4 } from '../services/VideoConverterService';

const getVideoDuration = (file) => {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.src = url;
    video.onloadedmetadata = () => {
      resolve({ file, url, duration: video.duration, name: file.name, error: false });
    };
    video.onerror = () => {
      resolve({ file, url, duration: 0, name: file.name, error: true });
    };
  });
};

const extractTimestamp = (filename) => {
  const match = filename.match(/_(\d+)/);
  if (match) {
    return parseInt(match[1], 10);
  }
  return 0;
};

export const VideoPlayer = forwardRef(({ isGlobalPlaying, title, showControls }, ref) => {
  const containerRef = useRef(null);
  const internalVideoRef = useRef(null);
  const pendingSeekRef = useRef(null);

  const [playlist, setPlaylist] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  
  const [isLoadingMetadata, setIsLoadingMetadata] = useState(false);
  const [currentTimeOffset, setCurrentTimeOffset] = useState(0);
  const [playbackState, setPlaybackState] = useState('playing'); // 'playing', 'finished', 'stalled', 'error'

  const activeVideo = playlist[currentIndex] || null;
  const totalDuration = playlist.reduce((acc, curr) => acc + curr.duration, 0);

  // Background conversion processor
  useEffect(() => {
    const videoToConvertIndex = playlist.findIndex(v => v.error && !v.isConverted && !v.isConverting && !v.conversionFailed);
    
    if (videoToConvertIndex !== -1) {
      setPlaylist(prev => {
        const copy = [...prev];
        copy[videoToConvertIndex] = { ...copy[videoToConvertIndex], isConverting: true, conversionProgress: 0 };
        return copy;
      });
      
      const video = playlist[videoToConvertIndex];
      const source = video.file || video.url;
      
      convertToMp4(source, (prog) => {
        setPlaylist(prev => {
          const copy = [...prev];
          if (copy[videoToConvertIndex]) {
             copy[videoToConvertIndex] = { ...copy[videoToConvertIndex], conversionProgress: prog };
          }
          return copy;
        });
      }).then(newUrl => {
         const tempVideo = document.createElement('video');
         tempVideo.src = newUrl;
         tempVideo.onloadedmetadata = () => {
            setPlaylist(prev => {
               const copy = [...prev];
               if (copy[videoToConvertIndex]) {
                  copy[videoToConvertIndex] = { 
                    ...copy[videoToConvertIndex], 
                    url: newUrl, 
                    duration: tempVideo.duration, 
                    isConverting: false, 
                    isConverted: true,
                    error: false
                  };
               }
               return copy;
            });
         };
         tempVideo.onerror = () => {
            setPlaylist(prev => {
               const copy = [...prev];
               if (copy[videoToConvertIndex]) {
                  copy[videoToConvertIndex] = { ...copy[videoToConvertIndex], isConverting: false, conversionFailed: true };
               }
               return copy;
            });
         };
      }).catch(err => {
         setPlaylist(prev => {
           const copy = [...prev];
           if (copy[videoToConvertIndex]) {
             copy[videoToConvertIndex] = { ...copy[videoToConvertIndex], isConverting: false, conversionFailed: true };
           }
           return copy;
         });
      });
    }
  }, [playlist]);

  useImperativeHandle(ref, () => ({
    play: async () => {
      if (internalVideoRef.current && activeVideo && !activeVideo.error) {
        return internalVideoRef.current.play();
      }
    },
    pause: () => {
      if (internalVideoRef.current) {
        internalVideoRef.current.pause();
      }
    },
    setCurrentTime: (time) => {
      if (playlist.length === 0) return;
      let accumulated = 0;
      let targetIndex = 0;
      let timeInTargetVideo = 0;
      
      for (let i = 0; i < playlist.length; i++) {
        if (time <= accumulated + playlist[i].duration) {
          targetIndex = i;
          timeInTargetVideo = time - accumulated;
          break;
        }
        accumulated += playlist[i].duration;
        if (i === playlist.length - 1) {
          targetIndex = i;
          timeInTargetVideo = playlist[i].duration;
        }
      }
      
      if (targetIndex !== currentIndex) {
        setCurrentIndex(targetIndex);
        pendingSeekRef.current = timeInTargetVideo;
      } else {
        if (internalVideoRef.current) {
          internalVideoRef.current.currentTime = timeInTargetVideo;
          if (isGlobalPlaying && internalVideoRef.current.paused) {
            internalVideoRef.current.play().catch(() => {});
          }
        }
      }
      setPlaybackState('playing');
    },
    getDuration: () => {
      return totalDuration;
    },
    getCurrentTime: () => {
      if (internalVideoRef.current && playlist.length > 0) {
        let accumulated = 0;
        for (let i = 0; i < currentIndex; i++) {
          accumulated += playlist[i].duration;
        }
        return accumulated + internalVideoRef.current.currentTime;
      }
      return 0;
    }
  }));

  useEffect(() => {
    if (activeVideo && !activeVideo.error && internalVideoRef.current) {
      internalVideoRef.current.load();
      if (isGlobalPlaying) {
        setTimeout(() => {
          if (internalVideoRef.current && isGlobalPlaying) {
             internalVideoRef.current.play().catch(e => console.log("Erro auto-play:", e));
          }
        }, 50);
      }
    }
  }, [currentIndex, isGlobalPlaying, activeVideo]);

  const handleLoadedMetadata = () => {
    if (activeVideo && activeVideo.duration === 0 && internalVideoRef.current) {
       const dur = internalVideoRef.current.duration;
       if (dur && !isNaN(dur)) {
          setPlaylist(prev => {
             const copy = [...prev];
             copy[currentIndex] = { ...copy[currentIndex], duration: dur };
             return copy;
          });
       }
    }

    if (pendingSeekRef.current !== null && internalVideoRef.current) {
      internalVideoRef.current.currentTime = pendingSeekRef.current;
      if (isGlobalPlaying && internalVideoRef.current.paused) {
        internalVideoRef.current.play().catch(() => {});
      }
      pendingSeekRef.current = null;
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
    if (currentIndex < playlist.length - 1) {
      setCurrentIndex(prev => prev + 1);
      setPlaybackState('playing');
    } else {
      setPlaybackState('finished');
    }
  };

  const handleVideoError = async (e) => {
    console.error("Erro no player nativo", e);
    setPlaybackState('error');
  };

  const handleWaiting = () => setPlaybackState('stalled');
  const handlePlaying = () => setPlaybackState('playing');
  const handleStalled = () => {
    if (internalVideoRef.current && !internalVideoRef.current.paused) {
      setPlaybackState('stalled');
    }
  };

  const handleFiles = async (files, replace = false) => {
    if (!files || files.length === 0) return;
    setIsLoadingMetadata(true);
    
    let newItems = [];
    for (let i = 0; i < files.length; i++) {
      const metadata = await getVideoDuration(files[i]);
      newItems.push(metadata);
    }
    
    let combined = replace ? newItems : [...playlist, ...newItems];
    
    combined.sort((a, b) => {
      const timeA = extractTimestamp(a.name);
      const timeB = extractTimestamp(b.name);
      if (timeA > 0 && timeB > 0) {
        return timeA - timeB;
      }
      return 0;
    });
    
    setPlaylist(combined);
    if (replace || playlist.length === 0) {
      setCurrentIndex(0);
    }
    setPlaybackState('playing');
    setIsLoadingMetadata(false);
  };

  const formatTime = (timeInSeconds) => {
    if (isNaN(timeInSeconds)) return "00:00";
    const h = Math.floor(timeInSeconds / 3600).toString().padStart(2, '0');
    const m = Math.floor((timeInSeconds % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(timeInSeconds % 60).toString().padStart(2, '0');
    if (h > "00") return `${h}:${m}:${s}`;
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
                <input type="file" multiple accept="video/*" onChange={(e) => handleFiles(e.target.files, false)} style={{display: 'none'}} />
              </label>
              <label className="header-action-btn" title="Substituir todos os vídeos">
                <RefreshCcw size={14} />
                <span>Substituir</span>
                <input type="file" multiple accept="video/*" onChange={(e) => handleFiles(e.target.files, true)} style={{display: 'none'}} />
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
            onChange={(e) => handleFiles(e.target.files, false)} 
            style={{display: 'none'}} 
          />
        </label>
      ) : isLoadingMetadata ? (
        <div className="upload-placeholder" style={{ background: '#111' }}>
          <RefreshCw size={48} color="#3B82F6" className="spin-animation" />
          <span style={{ color: '#F8FAFC', fontSize: '16px', fontWeight: '600', marginTop: '16px' }}>
            Carregando Vídeos...
          </span>
          <span style={{ fontSize: '12px', color: '#94A3B8', textAlign: 'center', padding: '0 16px' }}>
            Calculando a duração da playlist para sincronização perfeita.
          </span>
        </div>
      ) : activeVideo && activeVideo.error ? (
        <div className="upload-placeholder" style={{ background: '#111' }}>
          <RefreshCw size={48} color="#3B82F6" className="spin-animation" />
          <span style={{ color: '#F8FAFC', fontSize: '16px', fontWeight: '600' }}>
            Aguardando Conversão...
          </span>
          <span style={{ fontSize: '12px', color: '#94A3B8', textAlign: 'center', padding: '0 16px' }}>
            O vídeo atual precisa ser adaptado e está na fila.
          </span>
          
          {activeVideo.isConverting && (
            <>
              <div className="progress-container">
                <div className="progress-bar-fill" style={{ width: `${Math.round(activeVideo.conversionProgress * 100)}%` }}></div>
              </div>
              <span style={{ fontSize: '14px', color: '#3B82F6', fontWeight: 'bold' }}>
                {Math.round(activeVideo.conversionProgress * 100)}% Concluído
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
            src={activeVideo.url}
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleEnded}
            onError={handleVideoError}
            onWaiting={handleWaiting}
            onPlaying={handlePlaying}
            onStalled={handleStalled}
            className="video-element"
            muted
            playsInline
          />
          
          {playbackState === 'finished' && (
            <div style={{ background: 'rgba(0,0,0,0.7)', position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', zIndex: 5 }}>
              <div style={{ padding: '16px', background: 'rgba(16, 185, 129, 0.2)', borderRadius: '50%', marginBottom: '12px' }}>
                <CheckCircle size={48} color="#10B981" />
              </div>
              <span style={{ color: '#10B981', fontSize: '20px', fontWeight: 'bold' }}>Finalizado</span>
              <span style={{ fontSize: '14px', color: '#E2E8F0', textAlign: 'center', marginTop: '8px' }}>
                A reprodução de todos os vídeos foi concluída.
              </span>
            </div>
          )}

          {(playbackState === 'stalled' || playbackState === 'error') && (
            <div style={{ background: 'rgba(0,0,0,0.7)', position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', zIndex: 5 }}>
              <div style={{ padding: '16px', background: 'rgba(245, 158, 11, 0.2)', borderRadius: '50%', marginBottom: '12px' }}>
                <AlertTriangle size={48} color="#FBBF24" />
              </div>
              <span style={{ color: '#FBBF24', fontSize: '20px', fontWeight: 'bold' }}>Vídeo Travado</span>
              <span style={{ fontSize: '14px', color: '#E2E8F0', textAlign: 'center', marginTop: '8px' }}>
                A reprodução encontrou um problema ou está aguardando carregamento.
              </span>
            </div>
          )}
          
          {showControls && (
            <div className="video-timer-badge" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
              <span>{formatTime(currentTimeOffset)} / {formatTime(totalDuration)}</span>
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
              <div key={idx} className={`playlist-ui-item ${idx === currentIndex ? 'active' : ''}`}>
                <div className="playlist-ui-info">
                  <span className="playlist-ui-name">{vid.name}</span>
                  {vid.isConverting ? (
                    <span className="playlist-ui-status converting">Convertendo {Math.round(vid.conversionProgress * 100)}%</span>
                  ) : vid.error ? (
                    <span className="playlist-ui-status queued">Na fila</span>
                  ) : vid.conversionFailed ? (
                    <span className="playlist-ui-status error">Erro</span>
                  ) : idx === currentIndex ? (
                    <span className="playlist-ui-status playing">Tocando agora</span>
                  ) : (
                    <span className="playlist-ui-status ready">{formatTime(vid.duration)}</span>
                  )}
                </div>
                {vid.isConverting && (
                  <div className="playlist-ui-progress-mini">
                    <div className="playlist-ui-progress-fill" style={{ width: `${vid.conversionProgress * 100}%` }}></div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});

VideoPlayer.displayName = 'VideoPlayer';
