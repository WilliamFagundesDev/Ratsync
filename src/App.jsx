import React, { useState, useEffect, useRef } from 'react';
import { VideoPlayer } from './components/VideoPlayer';
import { Metronome } from './components/Metronome';
import { Play, Pause, Clock } from 'lucide-react';
import './index.css';

function App() {
  const [isGlobalPlaying, setIsGlobalPlaying] = useState(false);
  const [realTime, setRealTime] = useState(new Date());
  const [showControls, setShowControls] = useState(true);
  
  const videoRefs = [useRef(null), useRef(null), useRef(null), useRef(null)];
  
  const [globalChronometer, setGlobalChronometer] = useState(0);
  const controlsTimeoutRef = useRef(null);

  useEffect(() => {
    const timer = setInterval(() => setRealTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let chronoTimer;
    if (isGlobalPlaying) {
      chronoTimer = setInterval(() => {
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
    } else {
      clearInterval(chronoTimer);
    }
    return () => {
      if(chronoTimer) clearInterval(chronoTimer);
    }
  }, [isGlobalPlaying, videoRefs]);

  const handleMouseMove = () => {
    setShowControls(true);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    controlsTimeoutRef.current = setTimeout(() => {
      if (isGlobalPlaying) {
        setShowControls(false);
      }
    }, 3000);
  };

  const handleGlobalPlayPause = () => {
    const nextPlayState = !isGlobalPlaying;
    setIsGlobalPlaying(nextPlayState);
    
    if (nextPlayState) {
      if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch((e) => console.log("Erro fullscreen:", e));
      }
    }
    
    videoRefs.forEach(ref => {
      if (ref.current && typeof ref.current.play === 'function') {
        if (nextPlayState) {
          ref.current.play().catch(e => console.log("Erro ao tocar vídeo:", e));
        } else {
          ref.current.pause();
        }
      }
    });
  };

  const handleGlobalSeek = (e) => {
    const time = Number(e.target.value);
    setGlobalChronometer(time);
    videoRefs.forEach(ref => {
      if (ref.current && ref.current.setCurrentTime) {
        ref.current.setCurrentTime(time);
      } else if (ref.current) {
        ref.current.currentTime = time;
      }
    });
  };

  const formatTime = (seconds) => {
    const h = Math.floor(seconds / 3600).toString().padStart(2, '0');
    const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    if (h > "00") return `${h}:${m}:${s}`;
    return `${m}:${s}`;
  };

  let maxDuration = 0;
  videoRefs.forEach(ref => {
    if (ref.current) {
      const dur = typeof ref.current.getDuration === 'function' ? ref.current.getDuration() : ref.current.duration;
      if (dur && !isNaN(dur) && dur > maxDuration) {
        maxDuration = dur;
      }
    }
  });

  return (
    <div 
      className={`app-container ${!showControls ? 'hide-cursor' : ''}`}
      onMouseMove={handleMouseMove}
      onClick={handleMouseMove}
    >
      {/* floating-top removido a pedido do usuário */}

      <div className="video-grid">
        {[0, 1, 2, 3].map((index) => (
          <VideoPlayer 
            key={index}
            title={`Câmera ${index + 1}`}
            ref={videoRefs[index]}
            isGlobalPlaying={isGlobalPlaying}
            showControls={showControls}
          />
        ))}
      </div>

      <div className={`floating-bottom ${showControls ? 'visible' : 'hidden'}`}>
        <div className="global-controls">
          {/* Top Row: Slider de ponta a ponta */}
          <div className="slider-row">
            <input 
              type="range" 
              min="0" 
              max={isNaN(maxDuration) || maxDuration === 0 ? 100 : maxDuration} 
              step="0.1" 
              value={globalChronometer}
              className="sync-slider full-width-slider"
              onChange={handleGlobalSeek}
            />
          </div>

          {/* Bottom Row: Botões */}
          <div className="controls-row">
            <button 
              className={`play-btn ${isGlobalPlaying ? 'playing' : ''}`}
              onClick={handleGlobalPlayPause}
            >
              {isGlobalPlaying ? <Pause size={24} /> : <Play size={24} />}
              <span>{isGlobalPlaying ? 'Pausar' : 'Tocar Todos'}</span>
            </button>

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
