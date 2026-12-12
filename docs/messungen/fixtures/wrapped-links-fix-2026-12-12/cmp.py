"""cmp.py <plain.bin> <linked.bin>: strips the OSC 8 sequences from the
recording with `-T hyperlinks` and a leading wrapper line `W|...` from both,
compares the rest byte for byte and lists the link targets."""
import difflib
import re
import sys

OSC8 = re.compile(rb'\x1b\]8;[^\x07\x1b]*;[^\x07\x1b]*(?:\x07|\x1b\\)')


def load(path):
    return re.sub(rb'^W\|[^\n]*\n', b'', open(path, 'rb').read())


plain, linked = load(sys.argv[1]), load(sys.argv[2])
links = OSC8.findall(linked)
stripped = OSC8.sub(b'', linked)
print('plain', len(plain), 'linked', len(linked), 'osc8', len(links),
      'stripped', len(stripped), 'equal', plain == stripped)
for uri in sorted({re.sub(rb'^\x1b\]8;[^;]*;', b'', l).rstrip(b'\x07\\\x1b') for l in links}):
    print('  target', uri.decode(errors='replace'))
if plain != stripped:
    for op in difflib.SequenceMatcher(None, plain, stripped, autojunk=False).get_opcodes():
        if op[0] != 'equal':
            print(' ', op[0], repr(plain[op[1]:op[2]][:120]), '->', repr(stripped[op[3]:op[4]][:120]))
