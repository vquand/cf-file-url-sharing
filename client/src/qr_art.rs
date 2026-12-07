//! Picture QR codes without breaking the data (the "QArt" technique, Russ Cox 2012).
//!
//! After the real text and its terminator, the rest of the data capacity is normally
//! filled with the fixed pad bytes 0xEC/0x11, which decoders never read. Here those
//! bytes are chosen instead. Reed-Solomon error correction, module placement and the
//! mask are all linear over GF(2), so every module is a known XOR of the free bits.
//! Gaussian elimination then picks free bits that give every spot of the theme's pixel
//! art its drawn value (dot or empty) and keep two empty rings around the figure.
//! Every module is valid QR data: no error correction is spent, so the code scans like
//! any plain QR. Short text leaves the most free bits; long text draws the art partly.

use crate::qr_theme::{QrTheme, Rgb};
use qrcode::bits::Bits;
use qrcode::canvas::{Canvas, MaskPattern};
use qrcode::{Color, EcLevel, Version};

const ECI_UTF8: u32 = 26;
const MASK: MaskPattern = MaskPattern::Checkerboard;
/// Empty rings kept around the outside of a figure.
const HALO: u8 = 2;

pub struct ArtCode {
    pub width: usize,
    pub modules: Vec<Color>,
    /// Palette color of each art dot that came out dark.
    pub paint: Vec<Option<Rgb>>,
    /// Share of art spots (dots and empty spots) that came out as drawn.
    pub art_hit: f32,
    /// Share of the empty rings around the figure that are light.
    pub halo_hit: f32,
}

/// Data bytes for `content` at `v`, and how many leading bytes are real (text + terminator).
pub fn data_bytes(content: &str, v: i16, ec: EcLevel) -> Option<(Vec<u8>, usize)> {
    let mut bits = Bits::new(Version::Normal(v));
    if !content.is_ascii() {
        bits.push_eci_designator(ECI_UTF8).ok()?;
    }
    bits.push_byte_data(content.as_bytes()).ok()?;
    let used_bits = bits.len() + 4; // + terminator
    bits.push_terminator(ec).ok()?;
    let bytes = bits.into_bytes();
    let used = used_bits.div_ceil(8).min(bytes.len());
    Some((bytes, used))
}

fn draw(template: &Canvas, bytes: &[u8], v: i16, ec: EcLevel) -> Canvas {
    let (data, ecc) = qrcode::ec::construct_codewords(bytes, Version::Normal(v), ec).expect("valid version and ec level");
    let mut c = template.clone();
    c.draw_data(&data, &ecc);
    c
}

/// Raw module value before masking, as dark = true.
fn raw_dark(c: &Canvas, x: usize, y: usize) -> bool {
    c.get(x as i16, y as i16).is_dark()
}

fn mask_bit(x: usize, y: usize) -> bool {
    // Checkerboard: invert where (x + y) is even.
    (x + y).is_multiple_of(2)
}

pub fn build(content: &str, theme: &QrTheme, v: i16) -> Option<ArtCode> {
    let ec = EcLevel::M;
    let (mut bytes, used) = data_bytes(content, v, ec)?;
    let version = Version::Normal(v);
    let w = version.width() as usize;
    let mut template = Canvas::new(version, ec);
    template.draw_all_functional_patterns();

    let functional: Vec<bool> = (0..w * w)
        .map(|i| qrcode::canvas::is_functional(version, w as i16, (i % w) as i16, (i / w) as i16))
        .collect();
    // Figure cells (any non-space art character), centered on the code.
    let ah = theme.art.len();
    let aw = theme.art.first().map_or(0, |r| r.chars().count());
    if aw + 18 > w || ah + 18 > w {
        return None; // keep clear of the finder patterns and format info
    }
    let (ox, oy) = (w / 2 - aw / 2, w / 2 - ah / 2);
    let mut art_at = vec![None::<char>; w * w];
    for (ry, row) in theme.art.iter().enumerate() {
        for (rx, ch) in row.chars().enumerate().filter(|&(_, c)| c != ' ') {
            art_at[(oy + ry) * w + ox + rx] = Some(ch);
        }
    }
    let color_of = |c: char| theme.palette.iter().find(|(k, _)| *k == c).map(|&(_, rgb)| rgb);

    // Wanted modules, most important first: art dots, empty spots inside, then the rings.
    let free = |i: &usize| !functional[*i];
    let dots: Vec<usize> = (0..w * w).filter(free).filter(|&i| art_at[i].and_then(color_of).is_some()).collect();
    let empties: Vec<usize> = (0..w * w).filter(free).filter(|&i| art_at[i] == Some('.')).collect();
    let mut wants: Vec<(usize, bool)> = dots.iter().map(|&i| (i, true)).collect();
    wants.extend(empties.iter().map(|&i| (i, false)));

    // Empty rings outside the figure (8-neighbour distance 1..=HALO), nearest ring first.
    let mut seen: Vec<bool> = art_at.iter().map(Option::is_some).collect();
    let mut halo: Vec<usize> = Vec::new();
    let mut ring: Vec<usize> = (0..w * w).filter(|&i| seen[i]).collect();
    for _ in 0..HALO {
        let mut next = Vec::new();
        for &i in &ring {
            let (x, y) = ((i % w) as isize, (i / w) as isize);
            for (dx, dy) in (-1isize..=1).flat_map(|dx| (-1isize..=1).map(move |dy| (dx, dy))) {
                let (nx, ny) = (x + dx, y + dy);
                if nx < 0 || ny < 0 || nx as usize >= w || ny as usize >= w {
                    continue;
                }
                let n = ny as usize * w + nx as usize;
                if !seen[n] {
                    seen[n] = true;
                    next.push(n);
                }
            }
        }
        halo.extend(next.iter().copied().filter(|n| !functional[*n]));
        ring = next;
    }
    wants.extend(halo.iter().map(|&n| (n, false)));

    // Effect of each free bit on each wanted module (a row of GF(2) coefficients).
    let free_bits = (bytes.len() - used) * 8;
    let words = free_bits.div_ceil(64).max(1);
    let mut rows = vec![vec![0u64; words]; wants.len()];
    let zero = vec![0u8; bytes.len()];
    for j in 0..free_bits {
        let mut unit = zero.clone();
        unit[used + j / 8] = 0x80 >> (j % 8);
        let c = draw(&template, &unit, v, ec);
        for (k, &(i, _)) in wants.iter().enumerate() {
            if raw_dark(&c, i % w, i / w) {
                rows[k][j / 64] |= 1 << (j % 64);
            }
        }
    }

    // Targets relative to the picture with all free bits zero.
    for b in &mut bytes[used..] {
        *b = 0;
    }
    let base = draw(&template, &bytes, v, ec);

    // Incremental Gaussian elimination; conflicting wants are dropped (later = less important).
    let mut basis: Vec<(Vec<u64>, bool, usize)> = Vec::new();
    for (k, &(i, dark)) in wants.iter().enumerate() {
        let (x, y) = (i % w, i / w);
        let mut r = rows[k].clone();
        let mut t = dark ^ mask_bit(x, y) ^ raw_dark(&base, x, y);
        for (b, bt, p) in &basis {
            if r[p / 64] >> (p % 64) & 1 == 1 {
                r.iter_mut().zip(b).for_each(|(a, b)| *a ^= b);
                t ^= bt;
            }
        }
        if let Some(p) = (0..free_bits).find(|&p| r[p / 64] >> (p % 64) & 1 == 1) {
            basis.push((r, t, p));
        }
    }

    // Unconstrained bits get pseudo-random values so the texture looks like normal data.
    let mut seed = content.bytes().fold(0x9E37_79B9_7F4A_7C15u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01B3));
    let mut x = vec![0u64; words];
    for word in &mut x {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        *word = seed;
    }
    for (r, t, p) in basis.iter().rev() {
        let parity = r.iter().zip(&x).fold(0u32, |acc, (a, b)| acc ^ (a & b).count_ones()) & 1 == 1;
        let others = parity ^ (x[p / 64] >> (p % 64) & 1 == 1);
        if others ^ t {
            x[p / 64] |= 1 << (p % 64);
        } else {
            x[p / 64] &= !(1 << (p % 64));
        }
    }
    for j in 0..free_bits {
        if x[j / 64] >> (j % 64) & 1 == 1 {
            bytes[used + j / 8] |= 0x80 >> (j % 8);
        }
    }

    let mut canvas = draw(&template, &bytes, v, ec);
    canvas.apply_mask(MASK);
    let modules = canvas.into_colors();
    let paint: Vec<Option<Rgb>> = (0..w * w)
        .map(|i| art_at[i].and_then(color_of).filter(|_| modules[i] == Color::Dark))
        .collect();
    let share = |cells: &[usize], want: Color| {
        cells.iter().filter(|&&i| modules[i] == want).count() as f32 / cells.len().max(1) as f32
    };
    let art_total = (dots.len() + empties.len()).max(1) as f32;
    let art_hit = (share(&dots, Color::Dark) * dots.len() as f32 + share(&empties, Color::Light) * empties.len() as f32) / art_total;
    let halo_hit = share(&halo, Color::Light);
    Some(ArtCode { width: w, modules, paint, art_hit, halo_hit })
}
