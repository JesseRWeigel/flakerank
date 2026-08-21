# MUST BE REFUSED: reading the implementation is not independence either.
import pathlib

text = pathlib.Path("src/rank.mjs").read_text()
print(len(text))
