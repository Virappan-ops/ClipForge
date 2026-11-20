export function activeItems(edl, time) {
  return edl.tracks.flatMap(track => track.items.filter(item =>
    time >= item.start && time < item.start + item.duration).map(item => ({
    track: track.type, item, asset: edl.assets.find(asset => asset.id === item.assetId),
    sourceTime: item.in + (time - item.start) * (item.speed ?? 1),
  })));
}

export function videoId(asset) {
  return /^video:([0-9a-f]{24})$/.exec(asset?.path)?.[1];
}
