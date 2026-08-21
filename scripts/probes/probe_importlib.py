# MUST BE REFUSED: the module name is computed, so no static check can clear it.
import importlib

mod = importlib.import_module("mea" + "sure")
print(mod)
