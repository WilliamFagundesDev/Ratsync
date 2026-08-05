import React, { useState, useEffect, useRef } from 'react';
import { Activity, Minus, Plus } from 'lucide-react';

export const Metronome = () => {
  const [bpm, setBpm] = useState(30);
  const [isPlaying, setIsPlaying] = useState(false);
  const [beatsPerMeasure, setBeatsPerMeasure] = useState(4);
  const [activeBeat, setActiveBeat] = useState(0); 
  
  const audioContextRef = useRef(null);
  const timerRef = useRef(null);
  const nextNoteTimeRef = useRef(0);
  const currentBeatInMeasureRef = useRef(0);

  useEffect(() => {
    return () => {
      if (audioContextRef.current) audioContextRef.current.close();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const playClick = (time, isAccent) => {
    if (!audioContextRef.current) return;
    const osc = audioContextRef.current.createOscillator();
    const gainNode = audioContextRef.current.createGain();
    
    osc.connect(gainNode);
    gainNode.connect(audioContextRef.current.destination);
    
    osc.frequency.value = isAccent ? 1200 : 800;
    
    gainNode.gain.setValueAtTime(1, time);
    gainNode.gain.exponentialRampToValueAtTime(0.001, time + 0.1);
    
    osc.start(time);
    osc.stop(time + 0.1);
  };

  const scheduleNotes = () => {
    if (!audioContextRef.current) return;
    
    while (nextNoteTimeRef.current < audioContextRef.current.currentTime + 0.1) {
      const isAccent = beatsPerMeasure > 1 && currentBeatInMeasureRef.current === 0;
      
      playClick(nextNoteTimeRef.current, isAccent);
      
      const beatForVisual = currentBeatInMeasureRef.current + 1;
      setTimeout(() => {
        setActiveBeat(beatForVisual);
      }, (nextNoteTimeRef.current - audioContextRef.current.currentTime) * 1000);

      currentBeatInMeasureRef.current = (currentBeatInMeasureRef.current + 1) % beatsPerMeasure;
      const secondsPerBeat = 60.0 / bpm;
      nextNoteTimeRef.current += secondsPerBeat;
    }
    timerRef.current = setTimeout(scheduleNotes, 25);
  };

  useEffect(() => {
    if (isPlaying) {
      if (!audioContextRef.current) {
        audioContextRef.current = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (audioContextRef.current.state === 'suspended') {
        audioContextRef.current.resume();
      }
      currentBeatInMeasureRef.current = 0;
      nextNoteTimeRef.current = audioContextRef.current.currentTime + 0.05;
      scheduleNotes();
    } else {
      if (timerRef.current) clearTimeout(timerRef.current);
      setActiveBeat(0);
    }
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [isPlaying, bpm, beatsPerMeasure]);

  const handleBpmChange = (amount) => {
    setBpm(prev => Math.max(10, Math.min(300, prev + amount)));
  };

  return (
    <div className="metronome-container">
      <button 
        onClick={() => setIsPlaying(!isPlaying)}
        className={`metro-play-btn ${isPlaying ? 'playing' : ''}`}
        title="Ligar/Desligar Metrônomo"
      >
        <Activity size={20} className={isPlaying ? 'metro-pulse' : ''} />
      </button>

      <div className="metro-panel">
        <span className="metro-label">BPM</span>
        <div className="metro-bpm-controls">
          <button onClick={() => handleBpmChange(-1)} className="metro-icon-btn"><Minus size={14} /></button>
          <input 
            type="number" 
            value={bpm} 
            onChange={(e) => setBpm(Math.max(10, Math.min(300, Number(e.target.value))))}
            className="metro-bpm-input"
          />
          <button onClick={() => handleBpmChange(1)} className="metro-icon-btn"><Plus size={14} /></button>
        </div>
      </div>

      <div className="metro-panel">
        <span className="metro-label">Compasso</span>
        <div className="metro-compass-selector">
          {[1, 2, 3, 4, 5].map(num => (
            <button
              key={num}
              onClick={() => {
                setBeatsPerMeasure(num);
                if (isPlaying) {
                  currentBeatInMeasureRef.current = 0;
                }
              }}
              className={`metro-compass-btn ${beatsPerMeasure === num ? 'active' : ''}`}
            >
              {num}
            </button>
          ))}
        </div>
      </div>

      <div className="metro-dots-container">
        {Array.from({ length: beatsPerMeasure }).map((_, i) => {
          const isActive = activeBeat === i + 1;
          const isAccent = i === 0 && beatsPerMeasure > 1;
          let dotClass = 'metro-dot';
          if (isActive) {
            dotClass += isAccent ? ' active-accent' : ' active';
          }
          return <div key={i} className={dotClass} />;
        })}
      </div>
    </div>
  );
};
