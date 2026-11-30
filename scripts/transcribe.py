"""Transcribe one media file with mlx-whisper; prints JSON {"text": ...} to stdout.
Usage: python transcribe.py <media_path> <model_repo>"""
import json
import sys

import mlx_whisper


def main() -> None:
    media, model = sys.argv[1], sys.argv[2]
    r = mlx_whisper.transcribe(
        media,
        path_or_hf_repo=model,
        language="zh",
        initial_prompt="以下是普通话的句子，使用简体中文。",
        condition_on_previous_text=False,
    )
    print(json.dumps({"text": r.get("text", "")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
