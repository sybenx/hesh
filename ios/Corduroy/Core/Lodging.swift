// Lodging (contract 0.9.4): where the rider is staying, learned with no setup. The phone's first
// good location of each local day, when it is outside every resort's boundary plus buffer, is where
// it spent the night. The latest one is kept.
import Foundation

struct Lodging: Codable, Equatable {
    var lat: Double
    var lon: Double
    var t: Int64
}

struct LodgingBook: Codable, Equatable {
    var lodging: Lodging?
    /// The local date whose first good location was already judged.
    var judgedDate: String?

    /// Judges the first good location (no worse than `lodging_radius_m`) of `date`; later ones that
    /// day change nothing. True when the lodging changed.
    @discardableResult
    mutating func consider(lat: Double, lon: Double, acc: Double?, t: Int64, date: String,
                           outsideEveryResort: Bool, radius: Double) -> Bool {
        guard judgedDate != date, let acc, acc <= max(radius, 50) else { return false }
        judgedDate = date
        guard outsideEveryResort else { return false }
        let new = Lodging(lat: lat, lon: lon, t: t)
        guard new != lodging else { return false }
        lodging = new
        return true
    }

    /// Meters to the lodging, when known.
    func meters(lat: Double, lon: Double) -> Double? {
        guard let l = lodging else { return nil }
        return Geo.distance(lat1: l.lat, lon1: l.lon, lat2: lat, lon2: lon)
    }
}
