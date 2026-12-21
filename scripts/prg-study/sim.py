"""Locate sim6510.py (the c64knowledgebase optimize-6510 plugin's 6510 core).

Set SIM6510_DIR to the directory holding sim6510.py; the default is the
sibling c64knowledgebase checkout.
"""
import os
import sys

_DEFAULT = os.path.join(os.path.dirname(__file__), '..', '..', '..',
                        'c64knowledgebase', 'plugins', 'c64-kb', 'skills', 'optimize-6510', 'scripts')
sys.path.insert(0, os.environ.get('SIM6510_DIR', _DEFAULT))
from sim6510 import CPU, load_prg, disassemble  # noqa: E402,F401
