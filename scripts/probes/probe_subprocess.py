# MUST BE REFUSED: shelling out to node would be running the implementation.
import subprocess

print(subprocess.run(["node", "-e", "1"], capture_output=True).returncode)
