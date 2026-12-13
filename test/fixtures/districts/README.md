# District layer fixtures (#102)

`senate-layer.json` and `assembly-layer.json`: the two NYS GIS Clearinghouse layer resources
(`<FeatureServer>/0?f=json`), recorded 2026-12-13, cut to the fields the code reads.

`senate.geojson` and `assembly.geojson`: a few features each. The attributes are the layers' own,
as recorded 2026-12-13 (Senate districts 1, 2 and 12; Assembly districts 90 and 34), without the
area and length fields. **The shapes are made up**: small squares off Long Island, one with a
hole (Senate 1, with Senate 2 inside the hole) and one MultiPolygon (Senate 12), so the
point-in-district tests can say exactly which points are inside. They are not the real shapes.
