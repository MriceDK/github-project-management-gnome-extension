{
  lib,
  stdenvNoCC,
  glib,
  gh,
  git,
  openssh,
}:

let
  uuid = "ghtray@ghtray.local";
in
stdenvNoCC.mkDerivation {
  pname = "gnome-shell-extension-ghtray";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ./extension;
    fileset = ./extension;
  };

  nativeBuildInputs = [ glib ];

  # Bake absolute paths in, so gnome-shell doesn't need gh/git on its PATH.
  postPatch = ''
    substituteInPlace lib/proc.js \
      --replace-fail "'@gh@'" "'${lib.getExe gh}'" \
      --replace-fail "'@git@'" "'${lib.getExe git}'" \
      --replace-fail "'@ssh@'" "'${lib.getExe' openssh "ssh"}'"
  '';

  buildPhase = ''
    runHook preBuild
    glib-compile-schemas --strict schemas
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/share/gnome-shell/extensions
    cp -r . $out/share/gnome-shell/extensions/${uuid}
    runHook postInstall
  '';

  passthru.extensionUuid = uuid;

  meta = {
    description = "Your team's GitHub work and CI status in the GNOME top bar";
    platforms = lib.platforms.linux;
  };
}
