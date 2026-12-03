"""Prepare independent BTCUSDT one-minute inputs for the recorded 5-minute Pine chart."""

import csv
import hashlib
import io
import sys
import zipfile
from pathlib import Path
from urllib.request import urlopen


ARCHIVES = {
    "2026-10": "17168f260306752e39177a6c038bb8952f52bf08ff20e36d8da6068732621f1c",
    "2026-11-01": "166e586106dda5083a32dbcf68108a80465bea04a60ba05ca3327fab7768a208",
    "2026-11-02": "0e75a73c1642747e22159cfb6a9059dd0556086fa74fabffe4f7f4166a3e7c65",
    "2026-11-03": "52d48d43d5fe174481b09d7f81eee932739e8b6de41de0b905322dd62ea148fe",
    "2026-11-04": "44c7dfc10dff28bd3050f0129c201872994f3f09e2b2d00a76bd44fb419e509d",
    "2026-11-05": "593269bd48415848f3dac0d77d647f65e7a1c089d64af5b5192da1bb1e1079c0",
    "2026-11-06": "b05f2db64ef66f9ae879525db6a4a4eedf5817bba5ccf4b607dba02b92701ae4",
}


def read_archive(destination, path, name, digest):
    file = destination / (name + ".zip")
    if file.exists():
        data = file.read_bytes()
    else:
        with urlopen(f"https://data.binance.vision/data/spot/{path}/{name}.zip", timeout=60) as response:
            data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Unexpected exchange archive hash for {name}")
    if not file.exists():
        file.write_bytes(data)
    return zipfile.ZipFile(io.BytesIO(data))


def main(destination):
    destination.mkdir(parents=True, exist_ok=True)
    start, stop = 1792368000000, 1794009600000
    output = io.StringIO()
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(["time", "open", "high", "low", "close", "volume"])
    next_time = start
    for date, digest in ARCHIVES.items():
        name = f"BTCUSDT-1m-{date}"
        group = "monthly" if len(date) == 7 else "daily"
        with read_archive(destination, f"{group}/klines/BTCUSDT/1m", name, digest) as archive, archive.open(name + ".csv") as member:
            for row in csv.reader(io.TextIOWrapper(member, encoding="utf-8")):
                time, remainder = divmod(int(row[0]), 1000)
                if not start <= time < stop:
                    continue
                if remainder or time != next_time:
                    raise ValueError(f"Missing or misaligned one-minute input at {next_time}")
                writer.writerow([time, *row[1:6]])
                next_time += 60_000
    if next_time != stop:
        raise ValueError(f"Incomplete exchange history through {stop}")
    payload = output.getvalue().encode()
    (destination / "minutes.csv").write_bytes(payload)
    print(f"{(stop-start)//60000} minutes, SHA-256 {hashlib.sha256(payload).hexdigest()}")
    name = "BTCUSDT-aggTrades-2026-11-06"
    digest = "ccd7b991253f57271b9795c0eb180c694961b5751ee030cd58006eb81750488b"
    with read_archive(destination, "daily/aggTrades/BTCUSDT", name, digest) as archive, archive.open(name + ".csv") as member:
        with (destination / "last-hour-trades.csv").open("w", encoding="utf-8", newline="") as output:
            writer = csv.writer(output, lineterminator="\n")
            writer.writerow(["microseconds", "price", "quantity"])
            for row in csv.reader(io.TextIOWrapper(member, encoding="utf-8")):
                if stop - 3600000 <= int(row[5]) // 1000 < stop:
                    writer.writerow([row[5], row[1], row[2]])


if __name__ == "__main__":
    main(Path(sys.argv[1]))
