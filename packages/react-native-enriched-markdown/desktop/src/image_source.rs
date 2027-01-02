//! Which image URLs the Markdown renderer loads, and how.
//!
//! By the time Markdown reaches the renderer, Paseo's app layer has already
//! acquired workspace images and rewritten them to `file://` URLs it owns, and
//! it has dropped sources it will not show. The renderer therefore loads only
//! absolute URLs it can identify: `http(s)://`, `file://` and `data:`. A bare
//! or relative path is never read from disk. How each kind loads stays inside
//! this module: callers resolve a URL and ask the result for its picture.

use data_url::DataUrl;
use gpui::{img, Image, ImageFormat, ObjectFit, SharedUri, StyledImage};
use std::path::PathBuf;
use std::sync::Arc;
use url::Url;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageSource(Source);

#[derive(Clone, Debug, PartialEq, Eq)]
enum Source {
    Remote(String),
    File(PathBuf),
    Embedded(Arc<Image>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageFit {
    Contain,
    Cover,
    Fill,
    ScaleDown,
}

impl ImageFit {
    /// Maps Markdown `image.resizeMode` to the image fit, matching the web/native contract.
    pub fn from_resize_mode(resize_mode: &str, default_cover: bool) -> Self {
        match resize_mode {
            "contain" => Self::Contain,
            "cover" => Self::Cover,
            "stretch" => Self::Fill,
            "center" | "none" => Self::ScaleDown,
            "" if default_cover => Self::Cover,
            "" => Self::Contain,
            _ => Self::Cover,
        }
    }

    fn to_gpui(self) -> ObjectFit {
        match self {
            Self::Contain => ObjectFit::Contain,
            Self::Cover => ObjectFit::Cover,
            Self::Fill => ObjectFit::Fill,
            Self::ScaleDown => ObjectFit::ScaleDown,
        }
    }
}

impl ImageSource {
    /// The picture GPUI loads and paints for this source, fitted inside its box.
    pub fn picture(&self) -> gpui::Img {
        self.picture_with_fit(ImageFit::Contain)
    }

    /// The picture GPUI loads and paints for this source with an explicit fit.
    pub fn picture_with_fit(&self, fit: ImageFit) -> gpui::Img {
        let picture = match &self.0 {
            Source::Remote(uri) => img(SharedUri::from(uri.clone())),
            Source::File(path) => img(path.clone()),
            Source::Embedded(image) => img(image.clone()),
        };
        picture.object_fit(fit.to_gpui())
    }
}

pub fn resolve_image_source(url: &str) -> Option<ImageSource> {
    let url = url.trim();
    let parsed = Url::parse(url).ok()?;
    match parsed.scheme() {
        // The parser repairs `https:example.com`, so the slashes are checked on
        // the authored text.
        "http" | "https" if has_authority_slashes(url) && parsed.has_host() => {
            Some(ImageSource(Source::Remote(parsed.into())))
        }
        "file" if is_local_file_url(&parsed) => parsed
            .to_file_path()
            .ok()
            .map(|path| ImageSource(Source::File(path))),
        "data" => embedded_image(parsed.as_str()),
        _ => None,
    }
}

fn has_authority_slashes(url: &str) -> bool {
    url.split_once(':')
        .is_some_and(|(_scheme, rest)| rest.starts_with("//"))
}

/// A `file:` URL on this machine. A named host is a network share on Windows.
fn is_local_file_url(url: &Url) -> bool {
    matches!(url.host_str(), None | Some("") | Some("localhost"))
}

/// A `data:` URL whose media type names a format GPUI decodes. Both the base64
/// and the percent-encoded body forms decode here.
fn embedded_image(url: &str) -> Option<ImageSource> {
    let data = DataUrl::process(url).ok()?;
    let mime = data.mime_type();
    let format = ImageFormat::from_mime_type(&format!("{}/{}", mime.type_, mime.subtype))?;
    let (bytes, _fragment) = data.decode_to_vec().ok()?;
    Some(ImageSource(Source::Embedded(Arc::new(Image::from_bytes(
        format, bytes,
    )))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn embedded(url: &str) -> (ImageFormat, Vec<u8>) {
        match resolve_image_source(url) {
            Some(ImageSource(Source::Embedded(image))) => (image.format(), image.bytes().to_vec()),
            other => panic!("expected an embedded image for {url:?}, got {other:?}"),
        }
    }

    #[test]
    fn http_and_https_urls_load_remotely() {
        assert_eq!(
            resolve_image_source("https://example.com/a.png"),
            Some(ImageSource(Source::Remote(
                "https://example.com/a.png".to_string()
            )))
        );
        assert_eq!(
            resolve_image_source("http://example.com/a.png?w=2"),
            Some(ImageSource(Source::Remote(
                "http://example.com/a.png?w=2".to_string()
            )))
        );
    }

    #[cfg(unix)]
    #[test]
    fn file_urls_become_decoded_paths_and_ignore_query_and_fragment() {
        assert_eq!(
            resolve_image_source("file:///tmp/paseo/a%20b.png"),
            Some(ImageSource(Source::File(PathBuf::from(
                "/tmp/paseo/a b.png"
            ))))
        );
        assert_eq!(
            resolve_image_source("file://localhost/tmp/a.png?x=1#frag"),
            Some(ImageSource(Source::File(PathBuf::from("/tmp/a.png"))))
        );
    }

    #[test]
    fn paths_that_are_not_absolute_urls_are_never_read() {
        for url in [
            "",
            "local/missing.png",
            "./a.png",
            "../../etc/passwd",
            "/etc/passwd",
            "~/secret.png",
            "C:\\Users\\a.png",
            "ftp://example.com/a.png",
            "file://remote-host/share/a.png",
            "https:example.com/a.png",
            "http:/example.com/a.png",
            "javascript:alert(1)",
        ] {
            assert_eq!(resolve_image_source(url), None, "{url:?} must not load");
        }
    }

    #[test]
    fn base64_data_urls_decode_each_raster_format() {
        assert_eq!(
            embedded("data:image/png;base64,iVBORw0KGgo="),
            (ImageFormat::Png, b"\x89PNG\r\n\x1a\n".to_vec())
        );
        assert_eq!(
            embedded("data:image/jpeg;base64,/9j/4A=="),
            (ImageFormat::Jpeg, b"\xff\xd8\xff\xe0".to_vec())
        );
        assert_eq!(
            embedded("data:image/jpg;base64,/9j/4A=="),
            (ImageFormat::Jpeg, b"\xff\xd8\xff\xe0".to_vec())
        );
        assert_eq!(
            embedded("data:image/webp;base64,UklGRg==").0,
            ImageFormat::Webp
        );
        assert_eq!(
            embedded("data:image/gif;base64,R0lGODlh").0,
            ImageFormat::Gif
        );
    }

    #[test]
    fn percent_encoded_data_urls_decode_including_svg() {
        assert_eq!(
            embedded("data:image/svg+xml,%3Csvg%3E%3C/svg%3E"),
            (ImageFormat::Svg, b"<svg></svg>".to_vec())
        );
    }

    #[test]
    fn data_urls_that_are_not_decodable_images_are_rejected() {
        for url in [
            "data:text/plain;base64,aGVsbG8=",
            "data:image/png;base64,not*base64",
            "data:image/png",
            "data:application/octet-stream;base64,AAAA",
        ] {
            assert_eq!(resolve_image_source(url), None, "{url:?} must not load");
        }
    }

    #[test]
    fn resize_modes_map_to_expected_object_fits() {
        assert_eq!(
            ImageFit::from_resize_mode("contain", false),
            ImageFit::Contain
        );
        assert_eq!(ImageFit::from_resize_mode("cover", false), ImageFit::Cover);
        assert_eq!(ImageFit::from_resize_mode("stretch", false), ImageFit::Fill);
        assert_eq!(
            ImageFit::from_resize_mode("center", false),
            ImageFit::ScaleDown
        );
        assert_eq!(
            ImageFit::from_resize_mode("none", false),
            ImageFit::ScaleDown
        );
        assert_eq!(ImageFit::from_resize_mode("", false), ImageFit::Contain);
        assert_eq!(ImageFit::from_resize_mode("", true), ImageFit::Cover);
    }
}
