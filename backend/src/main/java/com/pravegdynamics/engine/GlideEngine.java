package com.pravegdynamics.engine;

import com.pravegdynamics.terrain.TerrainModel;

import java.util.ArrayList;
import java.util.List;

/**
 * Core glide-reach physics engine for PravegDynamics.
 *
 * <p>This class is a pure Java utility — it has NO Spring dependencies —
 * so it can be unit-tested without loading the application context.
 * All inputs and constants are passed explicitly; nothing is auto-wired.
 *
 * <h2>Coordinate system</h2>
 * <p>Internally, all distances are computed in a local metric plane centred on
 * the launch point using an equirectangular projection. This approximation
 * introduces less than 0.1 % error for distances under 30 km, which covers all
 * expected paragliding glides. See docs/PHYSICS.md for the derivation.
 *
 * <h2>Physics overview</h2>
 * <ul>
 *   <li><strong>Step A</strong> — Wind-drifted reach circle: the glider drifts
 *       with the wind during its time-to-ground. The reach envelope is a circle
 *       centred on the drifted launch position, scaled by the planning margin M.
 *   <li><strong>Step B</strong> — Terrain clearance along the straight glide line
 *       (wind drift is ignored in this step as a conservative approximation; the
 *       actual wind-blown path may have better clearance).
 *   <li><strong>Path simulation</strong> — When the verdict is reachable, or when
 *       explicitly requested, a step-by-step simulation steers toward the target
 *       with wind correction applied each step.
 * </ul>
 *
 * <p>See docs/PHYSICS.md for full equations and approximation notes.
 */
public class GlideEngine {

    // =====================================================================
    // Constants (passed in via PhysicsConstants to stay configurable)
    // =====================================================================

    /** Metres per degree of latitude (approximate, constant). */
    private static final double METRES_PER_LAT_DEG = 111_320.0;

    // =====================================================================
    // Inner types
    // =====================================================================

    /**
     * Immutable physics constants, sourced from application.yml via AppProperties.
     * Keeping them separate from Spring config lets tests supply custom values.
     */
    public record PhysicsConstants(
            double margin,
            double clearanceM,
            int terrainSamples,
            double simDt,
            double arrivalRadiusM,
            double tightRatioThreshold,
            double maxWindSpeedMs,
            int maxSimSteps,
            int maxPathPoints) {

        /** Default constants matching the product specification. */
        public static PhysicsConstants defaults() {
            return new PhysicsConstants(
                    0.8,   // margin M
                    50.0,  // clearance C, metres
                    100,   // terrain samples N
                    1.0,   // simulation dt, seconds
                    20.0,  // arrival radius, metres
                    0.85,  // tight-ratio threshold (HEURISTIC)
                    40.0,  // max wind speed, m/s
                    100_000,
                    500);
        }
    }

    /** Glider polar: best-glide airspeed and sink rate at that speed. */
    public record GliderPolar(
            /** Best-glide airspeed in m/s (trim speed). */
            double trimMs,
            /** Sink rate at trim speed in m/s (positive = descending). */
            double sinkMs) {
    }

    /** Wind vector: components of the wind velocity the glider flies through. */
    public record WindVector(
            /** East component (positive = blowing east), m/s. */
            double eastMs,
            /** North component (positive = blowing north), m/s. */
            double northMs) {

        public static WindVector zero() {
            return new WindVector(0.0, 0.0);
        }

        /** Wind speed magnitude, m/s. */
        public double speedMs() {
            return Math.sqrt(eastMs * eastMs + northMs * northMs);
        }
    }

    /** Geographic point (WGS 84 decimal degrees). */
    public record GeoPoint(double lat, double lon) {}

    /** A single point along the simulated glide path. */
    public record PathPoint(
            double lat,
            double lon,
            /** Glider altitude above MSL, metres. */
            double heightM,
            /** Ground elevation above MSL at this point, metres. */
            double groundM) {
    }

    /** Verdict classification. */
    public enum Verdict {
        REACHABLE_WITH_MARGIN,
        REACHABLE_TIGHT,
        NOT_REACHABLE
    }

    /** Full result returned by {@link #predict}. */
    public record GlideResult(
            Verdict verdict,
            String reason,
            /** Ratio r = distance(T, circle_centre) / (M * v * t). Values > 1 → NOT_REACHABLE. */
            double ratio,
            /** Circle centre (wind-drifted launch position) in geographic coords. */
            GeoPoint circleCenter,
            /** Radius of the reach circle (M * v * t), metres. */
            double circleRadiusM,
            /** Still-air glide ratio G = v / s. */
            double glideRatio,
            /** Still-air time to ground, seconds. */
            double timeToGroundS,
            /** Minimum terrain clearance along the step-B line, metres. NaN if step A failed. */
            double minClearanceM,
            /** Distance along the step-B line where minimum clearance occurs, metres. NaN if step A failed. */
            double minClearanceAtDistanceM,
            /** Simulated path points; null if simulation was not requested or verdict is NOT_REACHABLE
             *  and includePath was false. */
            List<PathPoint> path) {
    }

    // =====================================================================
    // Engine entry point
    // =====================================================================

    private final PhysicsConstants cfg;
    private final TerrainModel terrain;

    /**
     * @param cfg     physics constants (from application.yml or test-supplied values)
     * @param terrain elevation source (injected; use {@link com.pravegdynamics.terrain.FlatTerrainStub}
     *                in tests that do not need real DEM data)
     */
    public GlideEngine(PhysicsConstants cfg, TerrainModel terrain) {
        this.cfg = cfg;
        this.terrain = terrain;
    }

    /**
     * Run the full glide analysis.
     *
     * @param launch      launch geographic point
     * @param launchAltM  launch altitude above MSL (metres); must be greater than DEM at launch
     * @param landing     landing geographic point
     * @param h0          launch altitude above the landing-field ground (metres)
     * @param polar       glider polar
     * @param wind        wind vector at glide altitude
     * @param includePath if true, run the path simulation and include points in the result
     * @return full glide result
     * @throws com.pravegdynamics.common.BadRequestException for invalid inputs
     */
    public GlideResult predict(
            GeoPoint launch,
            double launchAltM,
            GeoPoint landing,
            double h0,
            GliderPolar polar,
            WindVector wind,
            boolean includePath) {

        validateInputs(h0, polar, wind);

        // Local metric plane: metres east/north from launch point.
        // Equirectangular approximation; valid for distances < 30 km.
        double cosLat = Math.cos(Math.toRadians(launch.lat()));
        double metrPerLonDeg = METRES_PER_LAT_DEG * cosLat;

        // Convert landing to local metric coordinates.
        double tx = (landing.lon() - launch.lon()) * metrPerLonDeg; // east metres
        double ty = (landing.lat() - launch.lat()) * METRES_PER_LAT_DEG; // north metres

        double dist = Math.sqrt(tx * tx + ty * ty); // horizontal distance L→T

        // ---- Same-point edge case ----
        if (dist < 0.5) {
            // Document decision: same point → NOT_REACHABLE with a clear message.
            return new GlideResult(
                    Verdict.NOT_REACHABLE,
                    "Launch and landing are the same point.",
                    Double.NaN, toGeo(launch, 0, 0, metrPerLonDeg), 0,
                    0, 0, Double.NaN, Double.NaN, null);
        }

        // ---- Derived quantities ----
        double G = polar.trimMs() / polar.sinkMs();              // glide ratio
        double t = h0 / polar.sinkMs();                          // time to ground, seconds

        // ---- Step A: wind-drifted reach circle ----
        // The glider drifts with the wind for time t while descending.
        double cx = wind.eastMs() * t;   // circle centre, metres east
        double cy = wind.northMs() * t;  // circle centre, metres north

        double circleRadiusM = cfg.margin() * polar.trimMs() * t;

        // Distance from target to circle centre.
        double dxToTarget = tx - cx;
        double dyToTarget = ty - cy;
        double distToCenter = Math.sqrt(dxToTarget * dxToTarget + dyToTarget * dyToTarget);

        double ratio = distToCenter / circleRadiusM;

        GeoPoint circleCenter = toGeo(launch, cx, cy, metrPerLonDeg);

        if (ratio > 1.0) {
            List<PathPoint> path = includePath
                    ? simulatePath(launch, launchAltM, landing, tx, ty, dist, polar, wind, metrPerLonDeg)
                    : null;
            return new GlideResult(
                    Verdict.NOT_REACHABLE,
                    "Outside the wind-drifted glide circle.",
                    ratio, circleCenter, circleRadiusM,
                    G, t, Double.NaN, Double.NaN, path);
        }

        // ---- Step B: terrain clearance along the straight line L → T ----
        // Wind is intentionally ignored here; this is a conservative check on
        // the straight geometric line. See docs/PHYSICS.md §Step B.
        double minClearance = Double.MAX_VALUE;
        double minClearanceAtDist = 0;
        boolean terrainBlocked = false;
        double blockDistM = 0;
        double blockDeficit = 0;

        for (int i = 1; i <= cfg.terrainSamples(); i++) {
            double f = (double) i / cfg.terrainSamples();
            double px = f * tx;
            double py = f * ty;
            double sampleDist = f * dist;

            // Glider height at this fraction of the journey (still-air glide line).
            double gliderHeight = launchAltM - sampleDist / G;

            // Convert sample point back to geographic coords for DEM lookup.
            GeoPoint sampleGeo = toGeo(launch, px, py, metrPerLonDeg);
            double groundElev = terrain.heightAt(sampleGeo.lat(), sampleGeo.lon());

            double clearance = gliderHeight - groundElev;

            if (clearance < minClearance) {
                minClearance = clearance;
                minClearanceAtDist = sampleDist;
            }

            if (!terrainBlocked && clearance < cfg.clearanceM()) {
                terrainBlocked = true;
                blockDistM = sampleDist;
                blockDeficit = cfg.clearanceM() - clearance;
            }
        }

        if (terrainBlocked) {
            String reason = String.format(
                    "Terrain blocks the glide line %.0f m from launch " +
                    "(clearance deficit %.0f m below the required %.0f m minimum).",
                    blockDistM, blockDeficit, cfg.clearanceM());
            List<PathPoint> path = includePath
                    ? simulatePath(launch, launchAltM, landing, tx, ty, dist, polar, wind, metrPerLonDeg)
                    : null;
            return new GlideResult(
                    Verdict.NOT_REACHABLE,
                    reason,
                    ratio, circleCenter, circleRadiusM,
                    G, t, minClearance, minClearanceAtDist, path);
        }

        // ---- Verdict classification ----
        // The 0.85 threshold is a HEURISTIC — see docs/PHYSICS.md.
        Verdict verdict = (ratio > cfg.tightRatioThreshold())
                ? Verdict.REACHABLE_TIGHT
                : Verdict.REACHABLE_WITH_MARGIN;

        String reason = switch (verdict) {
            case REACHABLE_WITH_MARGIN -> "Reachable with margin.";
            case REACHABLE_TIGHT -> "Reachable, but little margin.";
            default -> "";
        };

        // ---- Path simulation (optional) ----
        List<PathPoint> path = null;
        if (includePath) {
            path = simulatePath(launch, launchAltM, landing, tx, ty, dist, polar, wind,
                    metrPerLonDeg);
        }

        return new GlideResult(
                verdict, reason, ratio, circleCenter, circleRadiusM,
                G, t, minClearance, minClearanceAtDist, path);
    }

    // =====================================================================
    // Path simulation
    // =====================================================================

    /**
     * Step-by-step glide simulation steering toward the target, with wind correction.
     *
     * <p>Algorithm per the product specification:
     * <ol>
     *   <li>u = unit vector from (x,y) toward T
     *   <li>va = v * u - w  (desired air velocity to track toward T)
     *   <li>Normalise va so |va| = v  (keep airspeed constant)
     *   <li>vg = va + w  (ground velocity = air velocity + wind)
     *   <li>Advance position and decrease height by s * dt
     * </ol>
     *
     * <p>Returns up to {@code cfg.maxPathPoints()} points after downsampling.
     */
    private List<PathPoint> simulatePath(
            GeoPoint launch,
            double launchAltM,
            GeoPoint landing,
            double tx, double ty, double dist,
            GliderPolar polar,
            WindVector wind,
            double metrPerLonDeg) {

        List<PathPoint> raw = new ArrayList<>();

        double x = 0.0;
        double y = 0.0;
        double h = launchAltM;
        double groundAtLaunch = terrain.heightAt(launch.lat(), launch.lon());

        raw.add(new PathPoint(launch.lat(), launch.lon(), h, groundAtLaunch));

        double v = polar.trimMs();
        double s = polar.sinkMs();
        double dt = cfg.simDt();

        for (int step = 0; step < cfg.maxSimSteps(); step++) {
            // Remaining vector to target.
            double dx = tx - x;
            double dy = ty - y;
            double remainingDist = Math.sqrt(dx * dx + dy * dy);

            if (remainingDist < cfg.arrivalRadiusM()) {
                break; // arrived
            }

            // Unit vector toward target.
            double ux = dx / remainingDist;
            double uy = dy / remainingDist;

            // Desired air-velocity vector to track toward target, corrected for wind.
            // va = v * u - w, then normalised back to |va| = v.
            double vax = v * ux - wind.eastMs();
            double vay = v * uy - wind.northMs();
            double vaSpeed = Math.sqrt(vax * vax + vay * vay);

            if (vaSpeed < 1e-9) {
                // Wind exactly cancels the desired direction; glider can't make progress.
                break;
            }

            // Normalise air velocity to maintain airspeed v.
            double scale = v / vaSpeed;
            vax *= scale;
            vay *= scale;

            // Ground velocity = air velocity + wind.
            double vgx = vax + wind.eastMs();
            double vgy = vay + wind.northMs();

            // Advance state.
            x += vgx * dt;
            y += vgy * dt;
            h -= s * dt;

            // Convert to geographic coordinates.
            GeoPoint pos = toGeo(launch, x, y, metrPerLonDeg);
            if (!terrain.covers(pos.lat(), pos.lon())) {
                break; // left DEM coverage
            }
            double groundElev = terrain.heightAt(pos.lat(), pos.lon());

            raw.add(new PathPoint(pos.lat(), pos.lon(), h, groundElev));

            if (h <= groundElev) {
                break; // hit the ground
            }
        }

        return downsample(raw, cfg.maxPathPoints());
    }

    // =====================================================================
    // Utility methods
    // =====================================================================

    /** Convert local metric (east, north) offsets back to geographic coordinates. */
    private static GeoPoint toGeo(GeoPoint origin, double eastM, double northM,
            double metrPerLonDeg) {
        double lat = origin.lat() + northM / METRES_PER_LAT_DEG;
        double lon = origin.lon() + eastM / metrPerLonDeg;
        return new GeoPoint(lat, lon);
    }

    /** Downsample a list to at most {@code maxPoints} by uniform stride. */
    static List<PathPoint> downsample(List<PathPoint> points, int maxPoints) {
        if (points.size() <= maxPoints) {
            return points;
        }
        List<PathPoint> result = new ArrayList<>(maxPoints);
        double stride = (double) (points.size() - 1) / (maxPoints - 1);
        for (int i = 0; i < maxPoints; i++) {
            result.add(points.get((int) Math.round(i * stride)));
        }
        return result;
    }

    /** Validate that all inputs satisfy the physics pre-conditions. */
    private void validateInputs(double h0, GliderPolar polar, WindVector wind) {
        if (polar.sinkMs() <= 0) {
            throw com.pravegdynamics.common.BadRequestException.negativeSinkRate();
        }
        if (polar.trimMs() <= 0) {
            throw com.pravegdynamics.common.BadRequestException.invalidGlider(
                    "Trim airspeed must be positive.");
        }
        if (h0 <= 0) {
            throw com.pravegdynamics.common.BadRequestException.launchAltitudeTooLow();
        }
        if (wind.speedMs() > cfg.maxWindSpeedMs()) {
            throw com.pravegdynamics.common.BadRequestException.windTooHigh(cfg.maxWindSpeedMs());
        }
    }
}
