"""`python -m prioby app.py [args]`: run the app with the SDK loaded. With no app: a self-check."""
import runpy
import sys

from . import _owner, _varint, pprof

if len(sys.argv) < 2:
    o = bytearray()
    _varint(300, o)
    assert o == b"\xac\x02"
    p = pprof([("async_wait", "nanoseconds"), ("calls", "count")], ("calls", "count"), [((("list_products", "a.py", 3),), [5_000_000, 2])], 1.0, 10.0)
    assert b"list_products" in p and b"async_wait" in p
    assert _owner(__file__, 9) == "<module>"  # a module-level line of this file
    print("self-check ok")
else:
    sys.argv = sys.argv[1:]
    runpy.run_path(sys.argv[0], run_name="__main__")
