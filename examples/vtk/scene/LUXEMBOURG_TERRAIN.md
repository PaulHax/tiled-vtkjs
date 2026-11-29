# Luxembourg terrain sample

The demo includes a crop of the [2024 LiDAR digital terrain model][dataset] from Luxembourg's Administration du cadastre et de la topographie (ACT), published under [CC0][license]. The source is the [bare-earth MNT GeoTIFF][raster] in EPSG:2169, at 0.5 m native resolution.

`luxembourgTerrain.bin` is a 361-column by 321-row WGS 84 grid covering about 5.2 by 4.7 km around the default point cloud. Columns run west to east and rows run south to north. Samples are little-endian unsigned 16-bit integers in decimeters above the source vertical datum. The scene applies the same local datum offset and scale that it uses for the Luxembourg point cloud.

To regenerate the grid, run this Python snippet from the scene directory with NumPy, pyproj and Rasterio installed. Rasterio reads the needed portions of the [source GeoTIFF][raster] using HTTP range requests.

```python
import numpy as np
from pyproj import Transformer
import rasterio
from rasterio.enums import Resampling
from rasterio.windows import from_bounds

url = (
    "https://s3.eu-central-1.amazonaws.com/download.data.public.lu/resources/"
    "bd-l-lidar2024-releve-3d-du-territoire-luxembourgeois/"
    "20241223-093912/MNT_Lidar2024.tif"
)
column, row = np.meshgrid(np.arange(-180, 181), np.arange(-140, 181))
longitude = 5.81726784 + column * 0.0002
latitude = 49.81813822 + row * 0.00013
project = Transformer.from_crs(4326, 2169, always_xy=True)
x, y = project.transform(longitude, latitude)

with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"), rasterio.open(url) as source:
    window = from_bounds(x.min() - 10, y.min() - 10, x.max() + 10, y.max() + 10, source.transform)
    window = window.round_offsets().round_lengths()
    rows, columns = round(window.height / 16), round(window.width / 16)
    raster = source.read(1, window=window, out_shape=(rows, columns),
                         resampling=Resampling.bilinear, masked=True)
    transform = source.window_transform(window) * rasterio.Affine.scale(
        window.width / columns, window.height / rows
    )

column, row = (~transform) * (x, y)
column -= 0.5
row -= 0.5
c, r = np.floor(column).astype(int), np.floor(row).astype(int)
fx, fy = column - c, row - r
lower = raster[r, c] * (1 - fx) + raster[r, c + 1] * fx
upper = raster[r + 1, c] * (1 - fx) + raster[r + 1, c + 1] * fx
elevation = lower * (1 - fy) + upper * fy
assert not np.ma.is_masked(elevation)
np.rint(np.asarray(elevation) * 10).astype("<u2").tofile("luxembourgTerrain.bin")
```

[dataset]: https://data.public.lu/en/datasets/lidar-2024-releve-3d-du-territoire-luxembourgeois/
[license]: https://creativecommons.org/publicdomain/zero/1.0/
[raster]: https://data.public.lu/en/datasets/r/507842e4-0272-48ab-84b4-33f06ccfe2ea
