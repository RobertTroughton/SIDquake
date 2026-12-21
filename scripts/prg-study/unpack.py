"""Run a self-extracting PRG's decruncher in the 6510 core and dump the 64 KB it leaves.

    python3 unpack.py in.prg mem.bin [entry_hex]

Runs from the BASIC SYS target (default $080D) until the CPU, having been in
$0000-$01FF (where crunchers copy their depacker), returns to an address
outside the SYS stub. Prints that address: the unpacked program's entry.
No I/O or ROM is emulated, so writes to $D000-$DFFF land in RAM.
"""
import sys
from sim import CPU, load_prg

cpu = CPU()
load_prg(cpu.mem, sys.argv[1])
entry = int(sys.argv[3], 16) if len(sys.argv) > 3 else 0x080D
cpu.pc = entry
in_low = False
for n in range(50_000_000):
    pc = cpu.pc
    if pc < 0x200:
        in_low = True
    elif in_low and not (entry <= pc < entry + 0x33):
        print('entry $%04x after %d instructions' % (pc, n))
        break
    cpu.step()
open(sys.argv[2], 'wb').write(bytes(cpu.mem))
