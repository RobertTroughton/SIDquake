"""Disassemble a 64 KB memory image: python3 dis.py mem.bin start_hex end_hex"""
import sys
from sim import disassemble

m = bytearray(open(sys.argv[1], 'rb').read())
a, e = int(sys.argv[2], 16), int(sys.argv[3], 16)
while a < e:
    text, length = disassemble(m, a)
    print('%04x  %-9s %s' % (a, ' '.join('%02x' % m[(a + i) & 0xFFFF] for i in range(length)), text))
    a += length
