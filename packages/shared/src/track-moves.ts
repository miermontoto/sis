// Temas movidos de álbum: el usuario saca un tema del álbum en el que lo publicó la
// fuente y lo pone en otro que ya existe. Es privado, como el resto de anotaciones del
// catálogo: el tema cuenta para el álbum de destino en las cifras y rankings de quien lo
// movió (y en su tracklist, al final salvo que diga disco y pista), y los demás siguen
// viéndolo donde estaba. Se guarda por el id canónico de merge del tema.

export interface TrackMove {
  /** id canónico (el que rankea) */
  trackId: string;
  albumId: string;
  /** el álbum del catálogo, al que vuelve al deshacerlo */
  originalAlbumId: string | null;
}

export interface TrackMoveInput {
  albumId: string;
  discNumber?: number | null;
  trackNumber?: number | null;
}
