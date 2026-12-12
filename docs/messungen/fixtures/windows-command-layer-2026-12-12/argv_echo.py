# Prints its arguments as base64 of UTF-8 JSON, so no console code page can
# change them on the way back.
import base64, json, sys
sys.stdout.write(base64.b64encode(json.dumps(sys.argv[1:], ensure_ascii=False).encode("utf-8")).decode("ascii"))
