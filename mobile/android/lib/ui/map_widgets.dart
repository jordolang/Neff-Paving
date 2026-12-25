import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';

import '../core/models.dart';

/// OpenStreetMap tiles (no API key). For production volume, point
/// [osmTileUrl] at a commercial tile provider per the OSM tile usage policy.
const osmTileUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const _userAgent = 'com.neffpaving.app';

TileLayer osmTiles() => TileLayer(urlTemplate: osmTileUrl, userAgentPackageName: _userAgent);

Widget osmAttribution() => const RichAttributionWidget(
      attributions: [TextSourceAttribution('OpenStreetMap contributors')],
    );

/// A small map with one pin (job service address).
class PinMap extends StatelessWidget {
  const PinMap({super.key, required this.latitude, required this.longitude, this.height = 200, this.label});

  final double latitude, longitude;
  final double height;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final point = LatLng(latitude, longitude);
    return SizedBox(
      height: height,
      child: FlutterMap(
        options: MapOptions(
          initialCenter: point,
          initialZoom: 15,
          interactionOptions: const InteractionOptions(flags: InteractiveFlag.pinchZoom | InteractiveFlag.drag),
        ),
        children: [
          osmTiles(),
          MarkerLayer(markers: [
            Marker(
              point: point,
              width: 40,
              height: 40,
              alignment: Alignment.topCenter,
              child: Tooltip(
                message: label ?? '',
                child: Icon(Icons.location_on, size: 40, color: Theme.of(context).colorScheme.primary),
              ),
            ),
          ]),
          osmAttribution(),
        ],
      ),
    );
  }
}

/// Esri satellite imagery (no API key), the same imagery the website's estimate map uses.
const esriImageryUrl = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

/// The area a customer outlined on the website's estimate map, over satellite imagery.
class SiteOutlineMap extends StatelessWidget {
  const SiteOutlineMap({super.key, required this.siteMap, this.height = 240});

  final SiteMap siteMap;
  final double height;

  @override
  Widget build(BuildContext context) {
    final color = Theme.of(context).colorScheme.primary;
    final center = LatLng(siteMap.latitude, siteMap.longitude);
    final points = [for (final p in siteMap.outline) LatLng(p.latitude, p.longitude)];
    return SizedBox(
      height: height,
      child: FlutterMap(
        options: MapOptions(
          initialCenter: center,
          initialZoom: 18,
          initialCameraFit: siteMap.hasOutline
              ? CameraFit.coordinates(coordinates: points, padding: const EdgeInsets.all(32), maxZoom: 19)
              : null,
          interactionOptions: const InteractionOptions(flags: InteractiveFlag.pinchZoom | InteractiveFlag.drag),
        ),
        children: [
          TileLayer(urlTemplate: esriImageryUrl, userAgentPackageName: _userAgent, maxNativeZoom: 19),
          if (siteMap.hasOutline)
            PolygonLayer(polygons: [
              Polygon(points: points, color: color.withValues(alpha: 0.3), borderColor: color, borderStrokeWidth: 3),
            ])
          else
            MarkerLayer(markers: [
              Marker(
                point: center,
                width: 40,
                height: 40,
                alignment: Alignment.topCenter,
                child: Icon(Icons.location_on, size: 40, color: color),
              ),
            ]),
          const RichAttributionWidget(attributions: [TextSourceAttribution('Imagery © Esri, Maxar, Earthstar Geographics')]),
        ],
      ),
    );
  }
}
