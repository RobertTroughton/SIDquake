"""Step the "Inflight entertainment" visualiser frame by frame and record its state.

    python3 inflight-frames.py mem.bin frames.json [frames]

mem.bin is unpack.py's output. Runs the init at $E20F, then per frame the
routines its raster IRQs call: $EBCB (colour-theme coroutine), $E4BD (music
play + clock) and $E52C (pattern parse, envelopes, spectrum). Addresses are
specific to that PRG; see docs/studies/inflight-visualiser.md.
"""
import json
import sys
from sim import CPU

cpu = CPU()
cpu.mem[:] = open(sys.argv[1], 'rb').read()
cpu.call(0xE20F)
out = []
for f in range(int(sys.argv[3]) if len(sys.argv) > 3 else 3000):
    cpu.call(0xEBCB)
    play = cpu.call(0xE4BD)
    sync = cpu.mem[0x103F]
    vis = cpu.call(0xE52C)
    m = cpu.mem
    out.append(dict(
        bars=list(m[0xFBB8:0xFBB8 + 40]), acc=list(m[0xFBFF:0xFBFF + 40]),
        lvl=list(m[0xED6A:0xED6A + 3]), wav=list(m[0xED7C:0xED7C + 3]),
        env=list(m[0xEE45:0xEE45 + 3]), st=list(m[0xEE33:0xEE33 + 3]),
        rowcol=m[0xDA08], d022=m[0xE4AF], d023=m[0xE4B6], sync=sync,
        cyc=[play, vis], sid=list(m[0xD400:0xD419])))
json.dump(out, open(sys.argv[2], 'w'))
