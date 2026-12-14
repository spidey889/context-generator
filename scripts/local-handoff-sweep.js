function hasLocalSweep(frames, sweeps, index, duration) {
  if (frames.some(stages => stages[index + 1].state === "upcoming"
      && (index === 0 || stages[0].progress >= 0.999)
      && stages[index].progress > 0.05 && stages[index].progress < 0.999)) return true;

  // A foreground tab may stall while Brave opens the destination. The first
  // frame after a stall can still show the old compositor value. Require a
  // real completion transition, a sampling gap and a subsequent full width.
  return sweeps.some(event => {
    if (event.index !== index || event.duration !== duration || event.to !== "scaleX(1)"
        || !/^scaleX\(0\.\d+\)$/.test(event.from)) return false;
    const end = frames.findIndex(stages => stages[0].at > event.at && stages[index].progress >= 0.999);
    if (end < 1 || frames[end][0].at - event.at < duration * 0.95) return false;
    return frames.slice(0, end).some((stages, i) => {
      const next = frames[i + 1][0].at;
      return stages[index].progress < 0.999 && stages[index + 1].state === "upcoming"
        && next - Math.max(stages[0].at, event.at) >= duration * 0.8;
    });
  });
}

module.exports = { hasLocalSweep };
