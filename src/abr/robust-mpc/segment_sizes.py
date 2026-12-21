"""Ekstrak ukuran segmen video lokal dari MPD Shaka dengan $Number%08d$."""
import argparse
import json
from pathlib import Path
import xml.etree.ElementTree as ET

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mpd", type=Path, nargs="?", default=Path("playlist.mpd"))
    parser.add_argument("--check", action="store_true", help="Cek timeline tanpa file video")
    args = parser.parse_args()
    root = ET.parse(args.mpd).getroot()
    folder = args.mpd.resolve().parent
    reps = root.findall(".//{*}AdaptationSet[@contentType='video']/{*}Representation")
    if not reps:
        parser.error("Representasi video tidak ditemukan.")
    sizes, missing = {}, []
    reference = None
    for rep in sorted(reps, key=lambda r: int(r.attrib["bandwidth"])):
        label = rep.attrib["height"] + "p"
        template = rep.find("{*}SegmentTemplate")
        media = template.attrib["media"]
        start = int(template.get("startNumber", 1))
        if "$Number%08d$" not in media or label in sizes:
            parser.error("Pola nama atau resolusi tidak didukung.")
        durations = []
        for s in template.findall("{*}SegmentTimeline/{*}S"):
            count = 1 + int(s.get("r", 0))
            if count <= 0:
                parser.error("Timeline dengan r negatif tidak didukung.")
            durations.extend([int(s.attrib["d"]) / int(template.attrib["timescale"])] * count)
        if not durations or (reference is not None and reference != (start, durations)):
            parser.error("Timeline kosong atau berbeda antarresolusi.")
        reference = (start, durations)
        print(f"{label}: {len(durations)} segmen, {min(durations)}–{max(durations)} detik")
        sizes[label] = []
        if args.check:
            continue
        for number in range(start, start + len(durations)):
            path = (folder / media.replace("$Number%08d$", f"{number:08d}")).resolve()
            if folder not in path.parents:
                parser.error("Lokasi segmen di luar folder MPD.")
            size = path.stat().st_size if path.is_file() else 0
            if not size:
                missing.append(str(path))
            sizes[label].append(size)
    if args.check:
        return
    if missing:
        parser.error(f"{len(missing)} file hilang/kosong. Contoh: {missing[0]}. Output tidak diperbarui.")
    for name, data in [("segment_sizes.json", sizes), ("segment_durations.json", durations)]:
        output = folder / name
        output.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        print(output)

if __name__ == "__main__":
    main()
