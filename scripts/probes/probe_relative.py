# MUST BE REFUSED: a relative import reaches into the package directory.
from . import measure

print(measure)
