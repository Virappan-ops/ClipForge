from scenedetect import ContentDetector, detect


def detect_scenes(path):
    spans = detect(path, ContentDetector(), start_in_scene=True)
    return {"scenes": [{"index": index, "start": start.seconds, "end": end.seconds}
                       for index, (start, end) in enumerate(spans)]}
