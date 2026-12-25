"""Loads the SDK in every Python process that starts with this folder on PYTHONPATH (prioby-run puts it there): the app, and the
worker processes it starts. Runs under any Python on the machine, so nothing here needs a new one."""
import os
import sys


def _load():
    here = os.path.dirname(os.path.abspath(__file__))
    me = sys.modules.pop("sitecustomize")

    def others(folders):
        return [p for p in folders if os.path.abspath(p) != here]
    sys.path[:] = others(sys.path)
    try:
        import sitecustomize  # noqa: F401  the image's own, which this one hides
    except ImportError:
        sys.modules["sitecustomize"] = me
    finally:
        if os.environ.get("PRIOBY_SDK_ENABLED"):
            sys.path.append(os.path.dirname(os.path.dirname(here)))  # last: after pip install it is site-packages
            try:
                import prioby  # noqa: F401
            except Exception as e:
                if "PRIOBY_CHILD" not in os.environ:
                    sys.stderr.write("prioby: not loaded: %r\n" % e)
            sys.path.pop()
            # for the processes this one starts: no startup line of their own, and this folder first (OpenTelemetry's loads no other)
            os.environ["PRIOBY_CHILD"] = "1"
            path = os.environ.get("PYTHONPATH")
            os.environ["PYTHONPATH"] = os.pathsep.join([here] + (others(path.split(os.pathsep)) if path else []))


_load()
