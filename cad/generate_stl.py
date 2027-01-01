#!/usr/bin/env python3
"""Параметрические 3D-модели настенного плоттера «Мурал».

Генерирует печатные детали в stl/ и описание stl/parts.json.
Зависимости: manifold3d, numpy, trimesh (см. cad/requirements.txt).

Пример:
    python3 cad/generate_stl.py
    python3 cad/generate_stl.py --marker-diameter 14.5 --belt-standoff 10
"""
import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
import trimesh
from manifold3d import Manifold

ROOT = Path(__file__).resolve().parent.parent


# ─────────────────────────── примитивы Manifold ───────────────────────────

def rounded_prism(w, h, thickness, r, z0=0.0):
    """Скруглённый прямоугольник w×h в XY, выдавленный по Z от z0 до z0+thickness."""
    if r <= 0.05:
        return Manifold.cube((w, h, thickness)).translate((-w / 2, -h / 2, z0))
    r = min(r, w / 2 - 0.05, h / 2 - 0.05)
    body = Manifold.cube((w, h - 2 * r, thickness)).translate((-w / 2, -(h / 2 - r), z0))
    body += Manifold.cube((w - 2 * r, h, thickness)).translate((-(w / 2 - r), -h / 2, z0))
    for sx in (-1, 1):
        for sy in (-1, 1):
            corner = Manifold.cylinder(thickness, r, quality=48)
            body += corner.translate((sx * (w / 2 - r), sy * (h / 2 - r), z0))
    return body


def hole_z(x, y, d, through):
    """Отверстие вдоль Z насквозь (через всю толщину детали)."""
    return Manifold.cylinder(through, d / 2, quality=64).translate((x, y, -1.0))


def hole_axis(axis, d, length, center):
    """Отверстие вдоль X или Y; center — середина отверстия."""
    cx, cy, cz = center
    cyl = Manifold.cylinder(length, d / 2, quality=64)
    if axis == 'x':
        cyl = cyl.rotate((0, 90, 0))
        return cyl.translate((cx - length / 2, cy, cz))
    if axis == 'y':
        cyl = cyl.rotate((-90, 0, 0))
        return cyl.translate((cx, cy - length / 2, cz))
    raise ValueError(axis)


def cut_box(x, y, z, sx, sy, sz):
    """Вырез-параллелепипед с центром в (x, y, z)."""
    return Manifold.cube((sx, sy, sz)).translate((x - sx / 2, y - sy / 2, z - sz / 2))


def to_trimesh(part):
    mesh = part.to_mesh()
    vertices = np.asarray(mesh.vert_properties, dtype=float)[:, :3]
    faces = np.asarray(mesh.tri_verts, dtype=np.int64)
    # manifold3d уже отдаёт согласованную ориентацию нормалей.
    return trimesh.Trimesh(vertices=vertices, faces=faces, process=True)


# ─────────────────────────── детали ───────────────────────────

def carriage_plate(args):
    """Главная пластина каретки: два мотора NEMA17, серва MG90S, направляющие маркера."""
    axis = args.axis_distance
    w = axis + 72.0
    h = args.plate_height
    t = args.plate_thickness
    part = rounded_prism(w, h, t, 8)

    # Два посадочных места NEMA17 (31×31 мм, вал в отверстии 24 мм).
    for sx in (-1, 1):
        cx = sx * axis / 2
        part -= hole_z(cx, 0, 24.0, t + 2)
        for dx in (-15.5, 15.5):
            for dy in (-15.5, 15.5):
                part -= hole_z(cx + dx, dy, 3.4, t + 2)

    # Направляющее отверстие маркера (маркер проходит сквозь пластину к стене).
    marker_y = -16.0
    part -= hole_z(0, marker_y, args.marker_diameter + 1.4, t + 2)

    # Карман сервопривода MG90S: корпус 23.4×12.6 мм насквозь, ушки — два винта M2.
    servo_y = 14.0
    part -= cut_box(0, servo_y, t / 2, 23.4, 12.6, t + 2)
    for sx in (-1, 1):
        part -= hole_z(sx * 13.9, servo_y, 2.2, t + 2)

    # Два направляющих винта M3 для держателя маркера (совпадают с pen_holder).
    for sx in (-1, 1):
        part -= hole_z(sx * 15.0, marker_y + 9.0, 3.4, t + 2)

    # Стойки/задняя крышка.
    for sx in (-1, 1):
        for sy in (-1, 1):
            part -= hole_z(sx * (w / 2 - 9), sy * (h / 2 - 9), 3.4, t + 2)

    # Два винта M3 в верхней части — крючки парковки для петель ремней.
    for sx in (-1, 1):
        part -= hole_z(sx * 32.0, h / 2 - 8.0, 3.4, t + 2)

    return part


def pen_holder(args):
    """Держатель маркера с прижимным винтом и креплением к качалке сервы."""
    w, h, t = 42.0, 32.0, 20.0
    part = rounded_prism(w, h, t, 5)

    # Отверстие под корпус маркера (Crayola и похожие).
    part -= hole_z(0, 0, args.marker_diameter + 0.4, t + 2)

    # Паз для сжатия: от отверстия до правого края.
    part -= cut_box(w / 2, 0, t / 2, w, 2.6, t + 2)

    # Прижимной винт M3 поперёк паза (сжимает губки).
    part -= hole_axis('y', 3.4, h + 2, (10.0, 0, t / 2))

    # Два отверстия под направляющие M3 (ходят по винтам, закреплённым в каретке).
    for sx in (-1, 1):
        part -= hole_z(sx * 15.0, 9.0, 3.6, t + 2)

    # Два отверстия M2 под качалку сервопривода MG90S (шаг 9 мм).
    for sx in (-1, 1):
        part -= hole_z(sx * 4.5, -10.0, 2.2, t + 2)

    return part


def motor_mount(args):
    """Проставка-крепление NEMA17 к пластине каретки; задаёт вынос ремня от стены."""
    w = h = 50.0
    t = args.belt_standoff
    part = rounded_prism(w, h, t, 6)
    part -= hole_z(0, 0, 24.0, t + 2)
    for dx in (-15.5, 15.5):
        for dy in (-15.5, 15.5):
            part -= hole_z(dx, dy, 3.4, t + 2)
    return part


def wall_bracket(args):
    """Кронштейн на стену с наклонным штырём под петлю ремня."""
    w, h, base_t = 44.0, 32.0, 5.0
    part = rounded_prism(w, h, base_t, 4)

    # Два отверстия под винты/анкеры к стене.
    for sx in (-1, 1):
        part -= hole_z(sx * 15.0, 0, 4.2, base_t + 2)

    # Утолщение у основания штыря.
    part += Manifold.cylinder(4.5, 4.9, quality=64).translate((0, 0, 3.5))

    # Штырь d=5 мм, 30° вверх от нормали стены: петля не соскакивает под натяжением.
    peg_len = 18.0
    peg = Manifold.cylinder(peg_len, 2.5, quality=64).rotate((-30, 0, 0))
    part += peg.translate((0, 0, 3.0))
    return part


def belt_loop(args):
    """Печатная петля на конце ремня GT2: отверстие под штырь и паз под ремень."""
    w, h, t = 28.0, 12.0, 4.0
    part = rounded_prism(w, h, t, 3.5)
    part -= hole_z(-8.0, 0, 5.6, t + 2)          # под штырь кронштейна/парковки
    part -= cut_box(3.0, 0, t / 2, 2.4, 6.8, t + 2)   # паз для ремня 6 мм
    for x in (-2.5, 7.5):                        # два паза под нейлоновую стяжку
        part -= cut_box(x, 0, t / 2, 2.0, 8.6, t + 2)
    return part


# ─────────────────────────── сборка и вывод ───────────────────────────

PARTS = [
    {
        'file': 'carriage_plate.stl', 'part': carriage_plate, 'qty': 1,
        'title': 'Пластина каретки', 'material': 'PETG',
        'print': 'Плашмя, без поддержек. 4 периметра, 30–40 % заполнения.',
        'note': 'Два мотора NEMA17, серва MG90S, отверстие маркера и направляющие.',
    },
    {
        'file': 'pen_holder.stl', 'part': pen_holder, 'qty': 1,
        'title': 'Держатель маркера', 'material': 'PETG',
        'print': 'Плашмя, без поддержек. 4 периметра, 30 % заполнения.',
        'note': 'Отверстие подбирается под диаметр маркера; прижимной винт M3.',
    },
    {
        'file': 'motor_mount.stl', 'part': motor_mount, 'qty': 2,
        'title': 'Крепление мотора (проставка)', 'material': 'PETG',
        'print': 'Плашмя, без поддержек. 4 периметра, 40 % заполнения.',
        'note': 'Толщина равна выносу ремня (по умолчанию 9 мм); ставится между NEMA17 и кареткой.',
    },
    {
        'file': 'wall_bracket.stl', 'part': wall_bracket, 'qty': 2,
        'title': 'Кронштейн на стену со штырём', 'material': 'PETG',
        'print': 'Основанием на стол; под штырь — поддержка или печать на боку. 5 периметров.',
        'note': 'Два винта/анкера к стене; наклонный штырь d=5 мм под петлю ремня.',
    },
    {
        'file': 'belt_loop.stl', 'part': belt_loop, 'qty': 2,
        'title': 'Петля на конце ремня', 'material': 'PETG',
        'print': 'Плашмя, без поддержек. 5 периметров, 100 % заполнения.',
        'note': 'Конец ремня GT2 сложить, вставить в паз и стянуть двумя нейлоновыми стяжками.',
    },
]


def main():
    parser = argparse.ArgumentParser(description='Генератор STL настенного плоттера «Мурал».')
    parser.add_argument('--out', default=str(ROOT / 'stl'), help='Папка для STL (по умолчанию stl/)')
    parser.add_argument('--marker-diameter', type=float, default=13.0,
                        help='Диаметр корпуса маркера, мм (по умолчанию 13 — Crayola)')
    parser.add_argument('--axis-distance', type=float, default=89.5,
                        help='Расстояние между осями моторов на каретке, мм')
    parser.add_argument('--belt-standoff', type=float, default=9.0,
                        help='Толщина проставки мотора / вынос ремня, мм')
    parser.add_argument('--plate-thickness', type=float, default=6.0, help='Толщина пластины каретки, мм')
    parser.add_argument('--plate-height', type=float, default=64.0, help='Высота пластины каретки, мм')
    parser.add_argument('--no-json', action='store_true', help='Не писать parts.json')
    args = parser.parse_args()

    if not (5.0 <= args.marker_diameter <= 30.0):
        parser.error('--marker-diameter должен быть от 5 до 30 мм')
    if args.axis_distance < 70:
        parser.error('--axis-distance должен быть не меньше 70 мм')
    if not (3.0 <= args.belt_standoff <= 30.0):
        parser.error('--belt-standoff должен быть от 3 до 30 мм')

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    manifest = []

    for spec in PARTS:
        model = spec['part'](args)
        if model.is_empty() or model.status().name != 'NoError':
            print(f"Ошибка построения {spec['file']}: {model.status().name}", file=sys.stderr)
            sys.exit(1)
        mesh = to_trimesh(model)
        mesh.export(out / spec['file'])
        ext = mesh.extents
        entry = {
            'file': spec['file'], 'title': spec['title'], 'qty': spec['qty'],
            'material': spec['material'], 'print': spec['print'], 'note': spec['note'],
            'watertight': bool(mesh.is_watertight),
            'volume_cm3': round(float(mesh.volume) / 1000.0, 1),
            'bbox_mm': [round(float(v), 1) for v in ext],
        }
        manifest.append(entry)
        print(f"{spec['file']:<20} {ext[0]:6.1f}×{ext[1]:5.1f}×{ext[2]:5.1f} мм  "
              f"{entry['volume_cm3']:6.1f} см³  watertight={entry['watertight']}")

    if not args.no_json:
        doc = {
            'generator': 'cad/generate_stl.py',
            'units': 'mm',
            'params': {
                'marker_diameter': args.marker_diameter,
                'axis_distance': args.axis_distance,
                'belt_standoff': args.belt_standoff,
                'plate_thickness': args.plate_thickness,
                'plate_height': args.plate_height,
            },
            'parts': manifest,
            'disclaimer': 'Модели не проверялись печатью и сборкой на реальном плоттере. Проверьте посадки перед печатью.',
        }
        (out / 'parts.json').write_text(json.dumps(doc, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(f'Готово: {len(manifest)} файлов STL и parts.json в {out}')


if __name__ == '__main__':
    main()
