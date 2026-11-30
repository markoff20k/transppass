let ctx: AudioContext | null = null;

/**
 * Dois toques curtos para o aviso crítico, gerados na hora (sem arquivo de áudio).
 * O navegador só toca depois de a pessoa ter interagido com a página; antes disso,
 * fica em silêncio sem erro.
 */
export function chime(): void {
  try {
    ctx ??= new AudioContext();
    const audio = ctx;
    if (audio.state === 'suspended') void audio.resume();
    const t0 = audio.currentTime;
    [880, 1318.5].forEach((freq, i) => {
      const start = t0 + i * 0.17;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
      osc.connect(gain).connect(audio.destination);
      osc.start(start);
      osc.stop(start + 0.5);
    });
  } catch {
    /* sem áudio neste aparelho */
  }
}
